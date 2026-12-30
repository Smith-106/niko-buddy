import { beforeEach, describe, expect, it, vi } from "vitest"

const mockListDirectory = vi.fn(async (_dir: string): Promise<Array<{ name: string; path: string; is_dir: boolean; mtime_ms?: number; children?: Array<{ name: string; path: string; is_dir: boolean; mtime_ms?: number }> }>> => {
  throw new Error("ENOENT")
})
const mockGetFileModifiedTime = vi.fn(async (_path: string): Promise<number> => {
  throw new Error("no tauri runtime")
})

vi.mock("@/commands/fs", async () => {
  const actual = await vi.importActual<typeof import("@/commands/fs")>("@/commands/fs")
  return {
    ...actual,
    listDirectory: (dir: string) => mockListDirectory(dir),
    getFileModifiedTime: (path: string) => mockGetFileModifiedTime(path),
  }
})

import { createDefaultStore, type UserMemoryStore } from "@/lib/user-memory"
import { logger } from "@/lib/utils"
import type { AntiAiAnalysisReport } from "@/lib/novel/de-ai"
import { registerNovelHostPorts, resetNovelHostPortsForTest } from "@/lib/novel/host-port"
import type { NovelReviewResult } from "@/lib/novel/review"
import {
  clearPriorChapterInvariantCache,
  listProjectFormalChaptersReadOnly,
} from "./mechanical-gate-helpers"
import {
  COMPACT_MAX_PINPOINT_HITS,
  MAX_PINPOINT_HITS,
  buildMechanicalGateWorkflowHint,
  buildPinpointSnippet,
  dedupeMechanicalIssues,
  runMechanicalGateForMcp,
  type MechanicalGateCompactReport,
  type MechanicalGateDeps,
  type MechanicalGateIssue,
  type MechanicalGateReport,
  type MechanicalGateSummary,
} from "./mechanical-gate"

/** 生成一段自然、干净、无同章段首/跨段句式重复且在默认字数规格区间（2200–3500 字）内的中文正文。 */
function buildCleanChapterProse(repeat = 46): string {
  const leadsA = [
    "青石", "檐水", "窄巷", "门槛", "铜锁", "堂屋", "凉茶", "借条",
    "木轮", "豆腐", "岔道", "炭笔", "袖袋", "屋檐", "窗纸", "灯芯",
    "账册", "石阶", "灰瓦", "竹篱", "风铃", "井栏", "药碾", "茶盏",
  ]
  const leadsB = ["边上", "深处", "外头", "旁边"]
  const tags = "零一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥"
  const out: string[] = []
  for (let i = 0; i < repeat; i += 1) {
    const lead = `${leadsA[i % leadsA.length]}${leadsB[Math.floor(i / leadsA.length) % leadsB.length]}`
    const tag = `${leadsA[(i * 5 + 1) % leadsA.length]}${tags[i % tags.length]}`
    const variant = i % 4
    if (variant === 0) {
      out.push(`${lead}静落，雨点敲${tag}石阶。陈砚试${tag}旧锁。`)
    } else if (variant === 1) {
      out.push(`${lead}幽暗，案留${tag}凉茶。指触${tag}瓷壁，冰凉彻骨。`)
    } else if (variant === 2) {
      out.push(`${lead}微响，老周推${tag}木车过街。车轮碾${tag}石缝，隔雨喊${tag}收摊。拐入${tag}东巷，街尾复归${tag}静谧。他把${tag}草帽压低，顺${tag}墙根摸行。忽闻${tag}低咳，门闩${tag}轻响。似自${tag}里头落锁，水漫${tag}鞋底边。檐水顺${tag}竹槽淌下，溅起${tag}细碎水花。远处传来${tag}犬吠，灯影落${tag}青石板。`)
    } else {
      out.push(`${lead}湿润，纸背抄${tag}门牌。墨迹洇${tag}角落，折入${tag}袖袋，掩木门。风过${tag}檐角，夜沉静。更夫${tag}敲梆，雨雾${tag}纸灯摇，水洼照${tag}微光。`)
    }
  }
  return out.join("\n\n")
}

function makeDeps(overrides: Partial<MechanicalGateDeps> = {}): MechanicalGateDeps {
  return {
    readFileText: vi.fn(async () => {
      throw new Error("ENOENT")
    }),
    runContinuityPreflight: vi.fn(async () => []),
    loadCharacterNames: vi.fn(async () => []),
    loadUserMemory: vi.fn(async () => createDefaultStore()),
    analyzeStatisticalFactors: vi.fn(async () => null),
    readDefaultTargetChars: () => 3000,
    readDefaultGenre: () => undefined,
    ...overrides,
  }
}

describe("mechanical-gate (zero-LLM read-only facade)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("干净正文的裁决为 mechanical_pass_pending_semantic（永不返回 pass），且 P2 quality 恒为 pending", async () => {
    const preflightMock = vi.fn(async () => [])
    const report = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: buildCleanChapterProse(46),
        chapterNumber: 5,
        genre: "悬疑",
      },
      makeDeps({ runContinuityPreflight: preflightMock }),
    )

    expect(report.mechanicalOnly).toBe(true)
    expect(report.semanticReviewCompleted).toBe(false)
    expect(report.verdict).toBe("mechanical_pass_pending_semantic")
    expect(report.verdict).not.toBe("pass")
    expect(report.blockingGate).toBeNull()
    expect(report.gates.quality).toMatchObject({
      priority: "P2",
      status: "pending",
      verdict: "pending",
    })
    expect(report.decisionGates.overall).toBe("pending")
    expect(report.decisionGates.quality.status).toBe("pending")
    expect(report.bodyStats.lengthStatus).toBe("ok")
    expect(report.meta.llmCalls).toBe(0)
    expect(report.meta.diskWrites).toBe(0)

    // 验证向连续性预检显式传入只读 + 非阻断审计选项（零磁盘写）
    expect(preflightMock).toHaveBeenCalledTimes(1)
    expect(preflightMock).toHaveBeenCalledWith(
      "/proj",
      5,
      expect.objectContaining({
        readOnly: true,
        includeNonBlockingAudit: true,
      }),
    )
  })

  it("经 extractDeAiChapterBody 剥离 frontmatter 与 H1 标题后再检测，并精准输出行列号/偏移/片段", async () => {
    const markdown = [
      "---",
      "title: 毫无疑问的秘密",
      "summary: 这一切显然都是伏笔",
      "---",
      "",
      "# 第1章 毫无疑问",
      "",
      "第一行干净句子，窗外飘着细雨。",
      "第二行出现毫无疑问这个总结腔词。",
    ].join("\n")

    const report = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: markdown, targetChars: 500 },
      makeDeps(),
    )

    // frontmatter 和标题中的「毫无疑问」「这一切」「显然」不得进入正文 pinpoint 命中
    const terms = report.metrics.pinpointHits.map((h) => h.term)
    expect(terms).not.toContain("这一切")
    expect(terms).not.toContain("显然")

    const hit = report.metrics.pinpointHits.find((h) => h.term === "毫无疑问")
    expect(hit).toBeDefined()
    expect(hit!.line).toBe(2)
    expect(hit!.column).toBe(6)
    expect(hit!.endIndex - hit!.startIndex).toBe("毫无疑问".length)
    expect(hit!.snippet).toContain("毫无疑问")
  })

  it("纯 frontmatter 空正文时优雅回退到 rawText 而不崩溃", async () => {
    const raw = "---\ntitle: 空章\n---\n"
    const report = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: raw },
      makeDeps(),
    )

    expect(report.mechanicalOnly).toBe(true)
    expect(report.bodyStats.bodyChars).toBe(raw.length)
    expect(report.bodyStats.lengthStatus).toBe("under_min")
  })

  it("严守门控优先级 Consistency(P0) > Anti-AI(P1) > Quality(P2)：P0 与 P1 同时 error 时 blockingGate=consistency 且 P0 前置", async () => {
    const p0Error: NovelReviewResult = {
      severity: "error",
      type: "consistency_mechanical",
      message: "已故角色在第8章重新活跃",
      evidence: "character:林七",
      relatedMemory: "",
      suggestion: "删除已故角色的在场动作",
    }
    const heavySlop = [
      "毫无疑问，这一切显然说明了问题的复杂性，事实上无可否认的是，空气仿佛凝固。",
      "与此同时，紧接着就在这时，他心中五味杂陈，眼神变得坚定，目光交汇的瞬间似乎仿佛如同命运的安排。",
      "换句话说，简单来说，说白了在某种程度上他既感到失望又感到欣慰，不仅如此还充满微妙情绪。",
    ]
      .join("\n")
      .repeat(8)

    const report = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: heavySlop, chapterNumber: 8 },
      makeDeps({ runContinuityPreflight: async () => [p0Error] }),
    )

    expect(report.verdict).toBe("fail")
    expect(report.blockingGate).toBe("consistency")
    expect(report.gates.consistency.status).toBe("failed")
    expect(report.gates.anti_ai.status).toBe("failed")
    expect(report.gates.quality.status).toBe("pending")
    expect(report.decisionGates.overall).toBe("fail")
    expect(report.issues[0]?.priority).toBe("P0")
    expect(report.issues[0]?.gate).toBe("consistency")
  })

  it("P0 仅有 warning、P1 slop 触发 block 时：blockingGate=anti_ai 且前置 P0 warning 不被吞掉", async () => {
    const p0Warn: NovelReviewResult = {
      severity: "warning",
      type: "consistency_mechanical",
      message: "支线休眠 6 章未推进",
      evidence: "subplot:暗线",
      relatedMemory: "",
      suggestion: "适当回收或提及支线",
    }
    const heavySlop = "毫无疑问，这一切显然无可否认，事实上空气仿佛凝固，心中五味杂陈，眼神变得坚定，与此同时紧接着就在这时。".repeat(12)

    const report = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: heavySlop, chapterNumber: 8 },
      makeDeps({ runContinuityPreflight: async () => [p0Warn] }),
    )

    expect(report.verdict).toBe("fail")
    expect(report.blockingGate).toBe("anti_ai")
    expect(report.gates.consistency.warningCount).toBe(1)
    expect(report.gates.consistency.errorCount).toBe(0)
    expect(report.issues[0]?.priority).toBe("P0")
    expect(report.issues.some((i) => i.priority === "P1" && i.severity === "error")).toBe(true)
  })

  it("P0 读取 .novel/book-rules.json 校验 prohibitions / allowedDeviations / eraConstraints 与 fanficMode", async () => {
    const bookRulesJson = JSON.stringify({
      version: "1.0",
      prohibitions: ["灭世禁忌词", "豁免词"],
      allowedDeviations: ["豁免词"],
      eraConstraints: {
        enabled: true,
        period: "唐代",
        anachronismTerms: ["智能手机"],
      },
    })
    const text = `${buildCleanChapterProse(22)}\n\n他掏出智能手机，念出灭世禁忌词与豁免词。`

    const report = await runMechanicalGateForMcp(
      { projectPath: "/proj", text, chapterNumber: 3 },
      makeDeps({
        readFileText: async (path) => {
          if (path.endsWith("/.novel/book-rules.json")) return bookRulesJson
          throw new Error("ENOENT")
        },
      }),
    )

    expect(report.metrics.bookRules.loaded).toBe(true)
    expect(report.metrics.bookRules.verdict).toBe("violate")
    // 「灭世禁忌词」命中 error，「智能手机」命中 warn，「豁免词」被 allowedDeviations 豁免
    expect(report.metrics.bookRules.findings.map((f) => f.term)).toEqual(["灭世禁忌词", "智能手机"])
    expect(report.blockingGate).toBe("consistency")
    expect(report.verdict).toBe("fail")
    expect(report.gates.consistency.errorCount).toBe(1)
    expect(report.gates.consistency.warningCount).toBe(1)
  })

  it("P1 检测角色重复动作、轮唱、静默段、改写器腔、统计因子、用户避用词与字数超限", async () => {
    const userStore: UserMemoryStore = {
      ...createDefaultStore(),
      preferences: [
        {
          id: "pref-1",
          key: "avoid_words_custom",
          value: "骤然, 蓦地",
          category: "vocabulary",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
    }

    const statReport: AntiAiAnalysisReport = {
      factors: [
        {
          factor: "sentenceEntropy",
          value: 0.42,
          threshold: 0.7,
          warn: true,
          description: "句长熵偏低",
        },
      ],
      hasWarnings: true,
      warningCount: 1,
      summary: "[warn] 1 个因子触发警告: sentenceEntropy",
      calibrationSource: "synthetic-degraded",
    }

    const chorus = [
      "“快走！”",
      "“别回头！”",
      "“跟紧我！”",
      "“前面有光！”",
    ].join("\n\n")
    const silentParas = Array.from({ length: 9 }, (_, i) => `雨幕里的街巷空无一人，石阶湿滑第${i + 1}步。`).join("\n\n")
    const fillerBurst = "呃，嗯，那个，他低声咕哝着，骤然抬头，林墨推了推眼镜，林墨推了推眼镜，林墨推了推眼镜。"
    const longBody = [fillerBurst, chorus, silentParas, buildCleanChapterProse(45)].join("\n\n")

    const report = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: longBody,
        characterNames: ["林墨"],
        targetChars: 1500,
      },
      makeDeps({
        loadUserMemory: async () => userStore,
        analyzeStatisticalFactors: async () => statReport,
      }),
    )

    expect(report.metrics.characterActions.some((h) => h.action === "推眼镜" && h.totalCount >= 3)).toBe(true)
    expect(report.metrics.chorusHits.length).toBeGreaterThan(0)
    expect(report.metrics.silentStretches.length).toBeGreaterThan(0)
    expect(report.metrics.overCorrection.flags.length).toBeGreaterThan(0)
    expect(report.metrics.statisticalFactors.available).toBe(true)
    expect(report.metrics.statisticalFactors.hasWarnings).toBe(true)
    expect(report.metrics.avoidWordHits).toEqual([{ word: "骤然", count: 1 }])
    expect(report.bodyStats.lengthStatus).toBe("over_draft_max")

    const p1Messages = report.gates.anti_ai.issues.map((i) => i.message).join("\n")
    expect(p1Messages).toContain("角色行为模式")
    expect(p1Messages).toContain("轮唱对话信号")
    expect(p1Messages).toContain("角色长段静默")
    expect(p1Messages).toContain("改写痕迹警告")
    expect(p1Messages).toContain("统计因子警告")
    expect(p1Messages).toContain("命中用户避用词")
    expect(p1Messages).toContain("推荐参考")
    expect(p1Messages).toContain("非硬性上限")
    const overMaxIssue = report.gates.anti_ai.issues.find((i) => i.message.includes("推荐参考"))
    expect(overMaxIssue?.severity).toBe("info")
    expect(report.gates.quality.status).toBe("pending")
  })

  it("真实 fanficMode（canon / ooc）规则经 validateFanficChapter 生效：否定性格锁与未标注 OOC 均在 P0 拦截", async () => {
    const canonRulesJson = JSON.stringify({
      version: "1.0",
      prohibitions: [],
      allowedDeviations: [],
      protagonist: {
        name: "顾青",
        personalityLock: ["坚守底线"],
        behavioralConstraints: [],
      },
      fanficMode: "canon",
    })
    const canonReport = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `${buildCleanChapterProse(20)}\n\n顾青冷笑一声，他已经不再坚守底线。`,
        chapterNumber: 4,
      },
      makeDeps({
        readFileText: async (path) => {
          if (path.endsWith("/.novel/book-rules.json")) return canonRulesJson
          throw new Error("ENOENT")
        },
      }),
    )
    expect(canonReport.metrics.bookRules.loaded).toBe(true)
    expect(canonReport.metrics.bookRules.verdict).toBe("violate")
    expect(canonReport.metrics.bookRules.findings.some((f) => f.code === "fanfic_canon_lock")).toBe(true)
    expect(canonReport.blockingGate).toBe("consistency")
    expect(canonReport.verdict).toBe("fail")

    const oocRulesJson = JSON.stringify({
      version: "1.0",
      prohibitions: [],
      allowedDeviations: [],
      protagonist: {
        name: "顾青",
        personalityLock: ["冷漠克制"],
        behavioralConstraints: [],
      },
      fanficMode: "ooc",
    })
    const oocUnmarked = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `${buildCleanChapterProse(20)}\n\n顾青一反常态打破了冷漠克制的样子。`,
        chapterNumber: 4,
      },
      makeDeps({
        readFileText: async (path) => {
          if (path.endsWith("/.novel/book-rules.json")) return oocRulesJson
          throw new Error("ENOENT")
        },
      }),
    )
    expect(oocUnmarked.metrics.bookRules.verdict).toBe("violate")
    expect(oocUnmarked.metrics.bookRules.findings.some((f) => f.code === "fanfic_ooc_unmarked")).toBe(true)
    expect(oocUnmarked.blockingGate).toBe("consistency")

    const oocMarked = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `${buildCleanChapterProse(20)}\n\n【OOC】顾青一反常态打破了冷漠克制的样子。`,
        chapterNumber: 4,
      },
      makeDeps({
        readFileText: async (path) => {
          if (path.endsWith("/.novel/book-rules.json")) return oocRulesJson
          throw new Error("ENOENT")
        },
      }),
    )
    expect(oocMarked.metrics.bookRules.verdict).toBe("comply")
    expect(oocMarked.metrics.bookRules.findings).toEqual([])
  })

  it("buildPinpointSnippet 对 emoji 与 CJK Ext-B UTF-16 代理对边界安全，绝不切出孤立代理码元", async () => {
    const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
    const hasNoLoneSurrogates = (value: string): boolean => !loneSurrogateRe.test(value)
    // 构造精确命中低代理(from=2)与高代理(to-1=45)边界的文本：
    // 'x'(0) + 10×'😀'(1..20) + 'a'(21) + '毫无疑问'(22..25) + 'b'(26) + 11×'𠀀'(27..48)
    const text = `x${"😀".repeat(10)}a毫无疑问b${"𠀀".repeat(11)}`
    const startIndex = text.indexOf("毫无疑问")
    const endIndex = startIndex + "毫无疑问".length
    expect(startIndex).toBe(22)
    expect(endIndex).toBe(26)

    const snippet = buildPinpointSnippet(text, startIndex, endIndex)
    expect(hasNoLoneSurrogates(snippet)).toBe(true)
    expect(snippet.startsWith("…😀")).toBe(true)
    expect(snippet.endsWith("𠀀…")).toBe(true)
    expect(snippet).toContain("毫无疑问")

    // 端到端经 runMechanicalGateForMcp 验证 pinpointHits 同样无孤立代理码元
    const report = await runMechanicalGateForMcp(
      { projectPath: "/proj", text, targetChars: 500 },
      makeDeps(),
    )
    const hit = report.metrics.pinpointHits.find((h) => h.term === "毫无疑问")
    expect(hit).toBeDefined()
    expect(hasNoLoneSurrogates(hit!.snippet)).toBe(true)
  })

  it("pinpointHits 命中数超过 MAX_PINPOINT_HITS(200) 时严格截断并标注 pinpointTruncated=true", async () => {
    const manyHitsText = Array.from({ length: 220 }, (_, i) => `第${i + 1}句毫无疑问地出现。`).join("\n")
    const report = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: manyHitsText, targetChars: 3000 },
      makeDeps(),
    )
    expect(report.metrics.pinpointTotalCount).toBeGreaterThan(200)
    expect(report.metrics.pinpointHits).toHaveLength(200)
    expect(report.metrics.pinpointTruncated).toBe(true)
  })

  it("DEF-W2-012: book-rules.json 损坏或结构非法时 fail-closed 阻断（loaded=false，P0 consistency 报错，不抛未捕获异常）", async () => {
    for (const badJson of ["{not-valid-json", "[]", "null", "123"]) {
      const report = await runMechanicalGateForMcp(
        { projectPath: "/proj", text: buildCleanChapterProse(46), chapterNumber: 2 },
        makeDeps({
          readFileText: async (path) => {
            if (path.endsWith("/.novel/book-rules.json")) return badJson
            throw new Error("ENOENT")
          },
        }),
      )
      expect(report.metrics.bookRules.loaded).toBe(false)
      expect(report.metrics.bookRules.verdict).toBe("violate")
      expect(report.verdict).toBe("fail")
      expect(report.blockingGate).toBe("consistency")
      expect(report.gates.consistency.issues.some((i) => i.severity === "error")).toBe(true)
    }
  })

  it("AXIS-A-OBS-1: book-rules.json 存在错拼字段时透传 schemaErrors 触发 P0 consistency 阻断", async () => {
    const report = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: buildCleanChapterProse(46), chapterNumber: 2 },
      makeDeps({
        readFileText: async (path) => {
          if (path.endsWith("/.novel/book-rules.json")) {
            return JSON.stringify({ version: "1.0", prohibtions: ["灭世禁忌词"] })
          }
          throw new Error("ENOENT")
        },
      }),
    )
    expect(report.metrics.bookRules.loaded).toBe(true)
    expect(report.metrics.bookRules.verdict).toBe("violate")
    expect(report.metrics.bookRules.schemaErrors?.some((e) => e.path === "prohibtions")).toBe(true)
    expect(report.summary.verdict).toBe("fail")
    expect(report.summary.blockingGate).toBe("consistency")
    expect(
      report.issues.some((i) => i.priority === "P0" && i.evidence === "book_rules_schema_error: prohibtions"),
    ).toBe(true)

    const compactReport = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: buildCleanChapterProse(46), chapterNumber: 2, detailLevel: "compact" },
      makeDeps({
        readFileText: async (path) => {
          if (path.endsWith("/.novel/book-rules.json")) {
            return JSON.stringify({ version: "1.0", prohibtions: ["灭世禁忌词"] })
          }
          throw new Error("ENOENT")
        },
      }),
    )
    expect(compactReport.metricsSummary.bookRulesVerdict).toBe("violate")
  })

  // ── P1-B2: detailLevel("compact" | "full") / summary / dedupe / workflowHint ──

  it("P1-B2(1): 缺省与显式 detailLevel=full 均保留全量结构，并附带 detailLevel/summary/workflowHint", async () => {
    const clean = buildCleanChapterProse(46)
    const defaultReport: MechanicalGateReport = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: clean, chapterNumber: 5 },
      makeDeps(),
    )
    const explicitFull: MechanicalGateReport = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: clean, chapterNumber: 5, detailLevel: "full" },
      makeDeps(),
    )

    expect(MAX_PINPOINT_HITS).toBe(200)
    expect(COMPACT_MAX_PINPOINT_HITS).toBe(25)

    for (const report of [defaultReport, explicitFull]) {
      expect(report.detailLevel).toBe("full")
      expect(report.summary).toEqual({
        verdict: "mechanical_pass_pending_semantic",
        blockingGate: null,
        p0ErrorCount: 0,
        p0WarningCount: 0,
        p1ErrorCount: 0,
        p1WarningCount: 0,
        p2Status: "pending",
        nextAction: "proceed_to_p2_semantic_review",
      })
      expect(report.workflowHint).toContain("pending")
      expect(report.gates.quality.status).toBe("pending")
      expect(report.decisionGates.overall).toBe("pending")
      expect(report.metrics.slop.classification).toBe("clean")
    }
  })

  it("P1-B2(2): detailLevel=compact 省略大对象（无 gates/decisionGates/metrics）、去重 P0>P1 issues 并按优先级截断 25 条 pinpoint", async () => {
    const dupP0: NovelReviewResult = {
      severity: "error",
      type: "consistency_mechanical",
      message: "已故角色在第8章重新活跃",
      evidence: "character:林七",
      relatedMemory: "",
      suggestion: "删除已故角色的在场动作",
    }
    // 前 30 句为弱信号（1B/3），尾部放强信号 1A（毫无疑问），检验 compact 按优先级把 1A 排到前 25 条内！
    const weakPrefix = Array.from({ length: 30 }, (_, i) => `第${i + 1}段中他稍微微微显得有些迟疑。`).join("\n")
    const strongTail = "\n第31段毫无疑问是核心线索，这一切显然无可否认。"
    const text = `${weakPrefix}${strongTail}`

    const fullReport = await runMechanicalGateForMcp(
      { projectPath: "/proj", text, chapterNumber: 8, detailLevel: "full" },
      makeDeps({ runContinuityPreflight: async () => [dupP0, { ...dupP0 }] }),
    )
    const compactReport: MechanicalGateCompactReport = await runMechanicalGateForMcp(
      { projectPath: "/proj", text, chapterNumber: 8, detailLevel: "compact" },
      makeDeps({ runContinuityPreflight: async () => [dupP0, { ...dupP0 }] }),
    )

    expect(compactReport.detailLevel).toBe("compact")
    expect("gates" in compactReport).toBe(false)
    expect("decisionGates" in compactReport).toBe(false)
    expect("metrics" in compactReport).toBe(false)

    // 重复 P0 已去重且排在 P1 前面
    expect(compactReport.issues.filter((i) => i.message === dupP0.message)).toHaveLength(1)
    expect(compactReport.issues[0]?.priority).toBe("P0")
    expect(compactReport.summary).toMatchObject({
      verdict: "fail",
      blockingGate: "consistency",
      p0ErrorCount: 1,
      p2Status: "pending",
      nextAction: "fix_p0_consistency_then_recheck",
    })

    // compact pinpoint 严控 25 条且优先保留 1A/slop（末尾的「毫无疑问」必须跻身前 25 条）
    expect(compactReport.pinpointTotalCount).toBeGreaterThan(25)
    expect(compactReport.pinpointHits).toHaveLength(25)
    expect(compactReport.pinpointTruncated).toBe(true)
    expect(compactReport.pinpointHits.some((h) => h.term === "毫无疑问" && h.tier === "1A")).toBe(true)
    expect(compactReport.pinpointHits[0]?.tier === "1A" || compactReport.pinpointHits[0]?.tier === "slop").toBe(true)

    expect(compactReport.metricsSummary).toMatchObject({
      bookRulesLoaded: false,
      bookRulesVerdict: "comply",
      bookRulesFindingCount: 0,
    })
    expect(compactReport.workflowHint).toContain("P0")
    expect(compactReport.meta).toEqual({
      llmCalls: 0,
      diskWrites: 0,
      note: expect.any(String),
    })

    // compact 序列化体积显著小于 full
    expect(JSON.stringify(compactReport).length).toBeLessThan(JSON.stringify(fullReport).length)
  })

  it("P1-B2(3): dedupeMechanicalIssues 严格按 P0>P1 与 error>warning>info 排序去重并保留 continuityMeta", () => {
    const raw: MechanicalGateIssue[] = [
      {
        priority: "P1",
        gate: "anti_ai",
        severity: "warning",
        type: "style",
        message: "字数偏少",
        evidence: "len=500",
        suggestion: "扩充细节",
      },
      {
        priority: "P0",
        gate: "consistency",
        severity: "warning",
        type: "consistency_mechanical",
        message: "物品重复出现",
        evidence: "item:玉佩",
        suggestion: "核对归属",
      },
      {
        priority: "P0",
        gate: "consistency",
        severity: "error",
        type: "consistency_mechanical",
        message: "物品重复出现",
        evidence: "item:玉佩",
        suggestion: "修正归属",
      },
      {
        priority: "P0",
        gate: "consistency",
        severity: "error",
        type: "consistency_mechanical",
        message: "物品重复出现",
        evidence: "item:玉佩",
        suggestion: "修正归属",
        continuityMeta: {
          subtype: "item_dup",
          ref: "item:玉佩",
          chapter: 3,
        },
      },
      {
        priority: "P1",
        gate: "anti_ai",
        severity: "error",
        type: "anti_ai",
        message: "机械 slop 阻断",
        evidence: "penalty 8.0/10",
        suggestion: "改写",
      },
    ]

    const deduped = dedupeMechanicalIssues(raw)
    expect(deduped).toHaveLength(3)
    expect(deduped.map((i) => `${i.priority}:${i.severity}:${i.message}`)).toEqual([
      "P0:error:物品重复出现",
      "P1:error:机械 slop 阻断",
      "P1:warning:字数偏少",
    ])
    expect(deduped[0]?.continuityMeta).toEqual({
      subtype: "item_dup",
      ref: "item:玉佩",
      chapter: 3,
    })
    // 不修改原始输入数组元素
    expect(raw[2]?.continuityMeta).toBeUndefined()

    // 防御性兼容运行时缺失的 message / evidence（不得因 undefined.trim() 崩溃）
    const nullishDeduped = dedupeMechanicalIssues([
      {
        priority: "P1",
        gate: "anti_ai",
        severity: "warning",
        type: "style",
        message: undefined as unknown as string,
        evidence: null as unknown as string,
        suggestion: "检查",
      },
      {
        priority: "P1",
        gate: "anti_ai",
        severity: "warning",
        type: "style",
        message: "",
        evidence: "",
        suggestion: "检查",
      },
    ])
    expect(nullishDeduped).toHaveLength(1)
  })

  it("P1-B2(4): buildMechanicalGateWorkflowHint 覆盖全部四类门控状态并严守 P0>P1>P2 与 Draft-first", () => {
    const p0Blocked: MechanicalGateSummary = {
      verdict: "fail",
      blockingGate: "consistency",
      p0ErrorCount: 2,
      p0WarningCount: 1,
      p1ErrorCount: 1,
      p1WarningCount: 0,
      p2Status: "pending",
      nextAction: "fix_p0_consistency_then_recheck",
    }
    const p1Blocked: MechanicalGateSummary = {
      verdict: "fail",
      blockingGate: "anti_ai",
      p0ErrorCount: 0,
      p0WarningCount: 0,
      p1ErrorCount: 1,
      p1WarningCount: 2,
      p2Status: "pending",
      nextAction: "fix_p1_anti_ai_then_recheck",
    }
    const warnOnly: MechanicalGateSummary = {
      verdict: "warning",
      blockingGate: null,
      p0ErrorCount: 0,
      p0WarningCount: 1,
      p1ErrorCount: 0,
      p1WarningCount: 2,
      p2Status: "pending",
      nextAction: "review_warnings_then_semantic_review",
    }
    const passPending: MechanicalGateSummary = {
      verdict: "mechanical_pass_pending_semantic",
      blockingGate: null,
      p0ErrorCount: 0,
      p0WarningCount: 0,
      p1ErrorCount: 0,
      p1WarningCount: 0,
      p2Status: "pending",
      nextAction: "proceed_to_p2_semantic_review",
    }

    expect(buildMechanicalGateWorkflowHint(p0Blocked)).toContain("P0")
    expect(buildMechanicalGateWorkflowHint(p0Blocked)).toContain("chapter.write")
    const p1Hint = buildMechanicalGateWorkflowHint(p1Blocked, {
      detailLevel: "compact",
      pinpointTruncated: true,
      pinpointTotalCount: 42,
    })
    expect(p1Hint).toContain("P1")
    expect(p1Hint).toContain("42")
    expect(buildMechanicalGateWorkflowHint(warnOnly)).toContain("1 项 P0 警告")
    expect(buildMechanicalGateWorkflowHint(warnOnly)).toContain("2 项 P1 警告")
    expect(buildMechanicalGateWorkflowHint(passPending)).toContain("pending")
    expect(buildMechanicalGateWorkflowHint(passPending)).toContain("context.prepare_write")
  })

  it("SPEC-A2: compact 与 full 模式均暴露 tierAudit / repeatedOpenings(H11) / distanceRepetitions(X20) 与 P1 警告，且干净正文零误报", async () => {
    const cleanFull = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: buildCleanChapterProse(46), chapterNumber: 5 },
      makeDeps(),
    )
    const cleanCompact = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: buildCleanChapterProse(46), chapterNumber: 5, detailLevel: "compact" },
      makeDeps(),
    )
    expect(cleanFull.verdict).toBe("mechanical_pass_pending_semantic")
    expect(cleanFull.metrics.deAiSignals?.repeatedOpenings).toEqual([])
    expect(cleanFull.metrics.deAiSignals?.distanceRepetitions).toEqual([])
    expect(cleanCompact.metricsSummary.tier1aHits).toBe(0)
    expect(cleanCompact.metricsSummary.repeatedOpeningCount).toBe(0)
    expect(cleanCompact.metricsSummary.distanceRepetitionCount).toBe(0)
    expect(cleanCompact.paragraphRhythm?.h11Violations).toEqual([])
    expect(cleanCompact.textHygiene?.markdownLeaks).toEqual([])

    const noisyProse = [
      "陈砚站在廊下，窗外的铜铃轻响不停，毫无疑问事情远没有表面那么简单。",
      "陈砚站在廊下，只见檐角滴水落进青苔。",
      "卖茶人收起竹筐，沿石阶转身离开。",
      "陈砚站在廊下，窗外的铜铃轻响不停，众人一时无言。",
    ].join("\n\n")

    const fullReport = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: noisyProse, targetChars: 300 },
      makeDeps(),
    )
    const compactReport = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: noisyProse, targetChars: 300, detailLevel: "compact" },
      makeDeps(),
    )

    expect(fullReport.metrics.deAiSignals?.tierAudit?.tier1a.hitCount).toBeGreaterThan(0)
    expect(fullReport.metrics.deAiSignals?.repeatedOpenings.some((h) => h.opening.startsWith("陈砚"))).toBe(true)
    expect(fullReport.metrics.deAiSignals?.distanceRepetitions.some((h) => h.phrase === "窗外的铜铃轻响不停")).toBe(true)

    const p1AntiAiMsgs = fullReport.gates.anti_ai.issues
      .filter((i) => i.severity === "warning" && i.type === "anti_ai")
      .map((i) => i.message)
      .join("\n")
    expect(p1AntiAiMsgs).toContain("分级去 AI 味子分警告")
    expect(p1AntiAiMsgs).toContain("同章段首重复")
    expect(p1AntiAiMsgs).toContain("跨段远距句式重复")

    expect(compactReport.metricsSummary.tier1aHits).toBeGreaterThan(0)
    expect(compactReport.metricsSummary.tier1ABWeightedScore).toBeGreaterThanOrEqual(0)
    expect(compactReport.metricsSummary.repeatedOpeningCount).toBeGreaterThan(0)
    expect(compactReport.metricsSummary.distanceRepetitionCount).toBeGreaterThan(0)
    expect(compactReport.issues.some((i) => i.priority === "P1" && i.severity === "warning" && i.type === "anti_ai")).toBe(true)
  })

  it("W17 覆盖补齐 — defaultDeps hostPorts 分支、overrides 降级与 info 级别去重", async () => {
    resetNovelHostPortsForTest()
    const cleanText = buildCleanChapterProse(46)

    const defaultReport = await runMechanicalGateForMcp({
      projectPath: "/nonexistent-w17-gate",
      text: cleanText,
    })
    // DEF-W2-012: 非 Tauri 环境下默认读盘抛非 ENOENT 错误，必须 fail-closed 阻断而非静默放行
    expect(defaultReport.verdict).toBe("fail")
    expect(defaultReport.blockingGate).toBe("consistency")

    registerNovelHostPorts({
      wikiStore: {
        getState: () => ({ novelConfig: { chapterTargetChars: 2400, genre: "悬疑" } }),
        setState: vi.fn(),
      } as never,
    })
    try {
      const { readDefaultTargetChars: _omitTarget, readDefaultGenre: _omitGenre, ...hostPortDeps } = makeDeps()
      const hostPortReport = await runMechanicalGateForMcp(
        {
          projectPath: "/nonexistent-w17-gate",
          text: cleanText,
        },
        hostPortDeps,
      )
      expect(["mechanical_pass_pending_semantic", "warning"]).toContain(hostPortReport.verdict)
      expect(hostPortReport.bodyStats.lengthSpec.targetChars).toBe(2400)
    } finally {
      resetNovelHostPortsForTest()
    }

    const emptyOverrides = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: cleanText },
      makeDeps({
        readFileText: async (p) =>
          p.endsWith("de-ai-tiered-overrides.json") ? "   " : Promise.reject(new Error("ENOENT")),
      }),
    )
    expect(emptyOverrides.verdict).toBe("mechanical_pass_pending_semantic")

    const noOpOverrides = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: cleanText },
      makeDeps({ readFileText: async (p) => (p.endsWith("de-ai-tiered-overrides.json") ? "{}" : Promise.reject(new Error("ENOENT"))) }),
    )
    expect(noOpOverrides.verdict).toBe("mechanical_pass_pending_semantic")

    const activeOverrides = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: cleanText },
      makeDeps({
        readFileText: async (p) =>
          p.endsWith("de-ai-tiered-overrides.json")
            ? JSON.stringify({ disabledTerms: ["总而言之"] })
            : Promise.reject(new Error("ENOENT")),
      }),
    )
    expect(activeOverrides.verdict).toBe("mechanical_pass_pending_semantic")

    const deduped = dedupeMechanicalIssues([
      { priority: "P1", gate: "anti_ai", severity: "info", type: "style_tip", message: "提示", evidence: "段1", suggestion: "" },
      { priority: "P1", gate: "anti_ai", severity: "warning", type: "style_tip", message: "提示", evidence: "段1", suggestion: "" },
      { priority: "P0", gate: "consistency", severity: "error", type: "canon", message: "冲突", evidence: "段2", suggestion: "" },
    ])
    expect(deduped).toHaveLength(2)
    expect(deduped[0].severity).toBe("error")
    expect(deduped[1].severity).toBe("warning")

    const emptyTextReport = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: undefined as unknown as string,
        characterNames: ["  林夜  ", ""],
      },
      makeDeps({
        runContinuityPreflight: vi.fn(async () => [
          {
            severity: "warning" as const,
            type: "continuity",
            message: "连续性提示",
            evidence: "第1段",
            relatedMemory: "",
            suggestion: "核对",
            continuityMeta: { ruleId: "T-01" } as never,
          },
        ]),
      }),
    )
    expect(emptyTextReport.bodyStats.lineCount).toBe(0)
    expect(emptyTextReport.bodyStats.lengthStatus).toBe("under_min")

    const overMaxReport = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: cleanText, targetChars: 100 },
      makeDeps(),
    )
    expect(overMaxReport.bodyStats.lengthStatus).toBe("over_draft_max")
    const lengthInfo = overMaxReport.gates.anti_ai.issues.find((i) => i.message.includes("推荐参考"))
    expect(lengthInfo?.severity).toBe("info")
    expect(lengthInfo?.suggestion).toContain("严禁为凑/压字数删改有效剧情")
    expect(overMaxReport.gates.anti_ai.warningCount).toBe(0)
    expect(overMaxReport.gates.anti_ai.infoCount).toBeGreaterThanOrEqual(1)
    expect(overMaxReport.summary.p1WarningCount).toBe(0)
    expect(overMaxReport.verdict).toBe("mechanical_pass_pending_semantic")
    const underMinIssue = emptyTextReport.gates.anti_ai.issues.find((i) => i.message.includes("低于下限"))
    expect(underMinIssue?.severity).toBe("warning")
  })

  it("DEF-W2-012: 书规损坏/Schema 非法及角色/避用词/De-AI 覆写非 ENOENT 读取异常均转为 P0 阻断 error", async () => {
    const cleanText = buildCleanChapterProse(46)

    // 1. 损坏的 .novel/book-rules.json（SyntaxError）→ P0 error 阻断且 metrics.bookRules.verdict = violate
    const corruptBookRules = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: cleanText },
      makeDeps({
        readFileText: async (p) =>
          p.endsWith("book-rules.json") ? "{broken json" : Promise.reject(new Error("ENOENT")),
      }),
    )
    expect(corruptBookRules.verdict).toBe("fail")
    expect(corruptBookRules.blockingGate).toBe("consistency")
    expect(corruptBookRules.metrics.bookRules.verdict).toBe("violate")
    expect(corruptBookRules.gates.consistency.issues.some((i) => i.severity === "error")).toBe(true)

    // 2. .novel/book-rules.json EACCES 权限错误 → P0 error 阻断
    const eaccesBookRules = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: cleanText },
      makeDeps({
        readFileText: async (p) =>
          p.endsWith("book-rules.json")
            ? Promise.reject(new Error("EACCES: permission denied"))
            : Promise.reject(new Error("ENOENT")),
      }),
    )
    expect(eaccesBookRules.verdict).toBe("fail")
    expect(eaccesBookRules.blockingGate).toBe("consistency")
    expect(eaccesBookRules.metrics.bookRules.verdict).toBe("violate")

    // 3. 角色状态 / 避用词 / De-AI 覆写非 ENOENT 读错或损坏 → P0 error 阻断
    const charFail = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: cleanText },
      makeDeps({
        loadCharacterNames: async () => {
          throw new Error("EACCES: cannot read character-states.json")
        },
      }),
    )
    expect(charFail.verdict).toBe("fail")
    expect(charFail.blockingGate).toBe("consistency")

    const memoryFail = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: cleanText },
      makeDeps({
        loadUserMemory: async () => {
          throw new Error("corrupt user-memory.json")
        },
      }),
    )
    expect(memoryFail.verdict).toBe("fail")
    expect(memoryFail.blockingGate).toBe("consistency")

    const corruptOverride = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: cleanText },
      makeDeps({
        readFileText: async (p) =>
          p.endsWith("de-ai-tiered-overrides.json")
            ? "{not valid json"
            : Promise.reject(new Error("ENOENT")),
      }),
    )
    expect(corruptOverride.verdict).toBe("fail")
    expect(corruptOverride.blockingGate).toBe("consistency")

    const eaccesOverride = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: cleanText },
      makeDeps({
        readFileText: async (p) =>
          p.endsWith("de-ai-tiered-overrides.json")
            ? Promise.reject(new Error("EACCES: permission denied"))
            : Promise.reject(new Error("ENOENT")),
      }),
    )
    expect(eaccesOverride.verdict).toBe("fail")
    expect(eaccesOverride.blockingGate).toBe("consistency")
  })

  it("Wave P0: .novel/world-blueprint.json 宪法公理与 MCP mechanical-gate P0 双轨一致（含豁免与损坏 fail-closed）", async () => {
    const bpJson = JSON.stringify({
      version: "1.0",
      worldType: "玄幻",
      layers: {},
      crossRefs: [],
      axiomsStructured: [
        {
          id: "ban-gun",
          title: "禁热武器",
          statement: "严禁热武器",
          authority: "fiction_overrides_reality",
          enforcement: "hard_block",
          forbidTerms: ["左轮手枪"],
          exemptPhrases: ["前世梦境"],
          lockedAtChapter: 3,
        },
      ],
    })
    const cleanText = buildCleanChapterProse()
    const readBp = async (p: string) =>
      p.endsWith("world-blueprint.json") ? bpJson : Promise.reject(new Error("ENOENT"))

    const hit = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: `${cleanText}\n他掏出左轮手枪。`, chapterNumber: 5 },
      makeDeps({ readFileText: readBp }),
    )
    expect(hit.verdict).toBe("fail")
    expect(hit.blockingGate).toBe("consistency")
    expect(hit.gates.consistency.issues.some((i) => i.evidence === "world-axiom:ban-gun:0" && i.severity === "error")).toBe(true)

    const exempt = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: `${cleanText}\n他在前世梦境里仿佛见过左轮手枪。`, chapterNumber: 5 },
      makeDeps({ readFileText: readBp }),
    )
    expect(exempt.gates.consistency.issues.some((i) => i.evidence.startsWith("world-axiom:"))).toBe(false)

    const corrupt = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: cleanText, chapterNumber: 5 },
      makeDeps({
        readFileText: async (p) =>
          p.endsWith("world-blueprint.json") ? "{broken" : Promise.reject(new Error("ENOENT")),
      }),
    )
    expect(corrupt.verdict).toBe("fail")
    expect(corrupt.blockingGate).toBe("consistency")

    // Review fix HIGH-02: 非数组 axiomsStructured 在 failOnCorrupt 下 fail-closed，不抛出未捕获异常
    const malformed = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: cleanText, chapterNumber: 5 },
      makeDeps({
        readFileText: async (p) =>
          p.endsWith("world-blueprint.json")
            ? JSON.stringify({ version: "1.0", worldType: "玄幻", layers: {}, axiomsStructured: {} })
            : Promise.reject(new Error("ENOENT")),
      }),
    )
    expect(malformed.verdict).toBe("fail")
    expect(malformed.blockingGate).toBe("consistency")
  })

  it("Wave A: compact 与 full 均直接回传原文 bodySha256 与 exclamationSplit", async () => {
    const { computeCheckpointDigest } = await import("@/lib/novel/pipeline")
    const rawText = `---\ntitle: 测试章\n---\n\n${buildCleanChapterProse(10)}\n\n他压低声音：“走！”`
    const expectedSha = await computeCheckpointDigest(rawText)

    const compact = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: rawText, chapterNumber: 2, detailLevel: "compact" },
      makeDeps(),
    )
    expect(compact.bodySha256).toBe(expectedSha)
    expect(compact.exclamationSplit.narrationExclamations).toBe(0)
    expect(compact.exclamationSplit.dialogueExclamations).toBe(1)
    expect(compact.exclamationSplit.warnings).toEqual([])

    const full = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: `${rawText}\n\n轰然炸裂！`, chapterNumber: 2, detailLevel: "full" },
      makeDeps(),
    )
    expect(full.bodySha256).not.toBe(expectedSha)
    expect(full.exclamationSplit.narrationExclamations).toBe(1)
    expect(full.exclamationSplit.narrationExceeded).toBe(true)
    expect(full.exclamationSplit.warnings).toHaveLength(1)
  })

  it("Issue #109: 跨章声明式不变量校验检出单调退化（灵石 100→50）与冷却违例（未手填 lastUsedChapter）", async () => {
    const invariantsJson = JSON.stringify({
      schemaVersion: 1,
      conservationRules: [],
      monotonicBoundRules: [
        {
          id: "mono-spirit-stone",
          name: "灵石单调不减",
          metricKey: "灵石",
          unit: "块",
          monotonic: "non_decreasing",
        },
      ],
      cooldownRules: [
        {
          id: "cd-trump-card",
          name: "底牌冷却",
          triggerName: "底牌",
          minIntervalChapters: 5,
        },
      ],
      chapterRangeProhibitions: [],
      updatedAt: "2026-12-29T00:00:00.000Z",
    })
    const chapterFiles: Record<string, string> = {
      "/proj/wiki/chapters/第1章.md": "---\ntitle: 第一章\n---\n\n# 第1章\n\n林渊盘点储物袋，灵石共计100块。",
      "/proj/wiki/chapters/第2章.md": "---\ntitle: 第二章\n---\n\n# 第2章\n\n强敌逼近，他被迫掀开底牌脱身。",
    }
    const listChaptersMock = vi.fn(async () => [
      { name: "第1章.md", path: "/proj/wiki/chapters/第1章.md" },
      { name: "第2章.md", path: "/proj/wiki/chapters/第2章.md" },
    ])
    const readFileText = async (path: string) => {
      if (path === "/proj/.novel/invariants.json") return invariantsJson
      if (path in chapterFiles) return chapterFiles[path]!
      throw new Error("ENOENT")
    }
    const cleanText = buildCleanChapterProse(10)

    // 1) 跨章单调违例：Ch.1 灵石=100 → Ch.2 灵石=50
    const monoViolation = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `${cleanText}\n\n他低头数了数，灵石只剩50块。`,
        chapterNumber: 2,
      },
      makeDeps({ readFileText, listChapters: listChaptersMock }),
    )
    expect(monoViolation.verdict).toBe("fail")
    expect(monoViolation.blockingGate).toBe("consistency")
    expect(
      monoViolation.gates.consistency.issues.some(
        (i) => i.severity === "error" && i.message.includes("mono-spirit-stone") && i.evidence.includes("prev=100 -> curr=50"),
      ),
    ).toBe(true)

    // 2) 跨章冷却违例：Ch.2 使用底牌（未硬编码 lastUsedChapter）→ Ch.3 再次使用底牌（间隔 1 < 5）
    const cooldownViolation = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `${cleanText}\n\n灵石已达120块，可他还是亮出了底牌。`,
        chapterNumber: 3,
      },
      makeDeps({ readFileText, listChapters: listChaptersMock }),
    )
    expect(cooldownViolation.verdict).toBe("fail")
    expect(cooldownViolation.blockingGate).toBe("consistency")
    expect(
      cooldownViolation.gates.consistency.issues.some(
        (i) => i.severity === "error" && i.message.includes("cd-trump-card") && i.evidence.includes("lastUsedChapter=2"),
      ),
    ).toBe(true)

    // 3) 满足单调与冷却间隔（Ch.7 距离 Ch.2 间隔 5 >= 5）无不变量阻断
    const okLater = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `${cleanText}\n\n灵石增至150块，沉寂五章后终于再度祭出底牌。`,
        chapterNumber: 7,
      },
      makeDeps({ readFileText, listChapters: listChaptersMock }),
    )
    expect(
      okLater.gates.consistency.issues.some((i) => i.message.includes("[不变量")),
    ).toBe(false)

    // 4) 第 1 章不触发前序章节扫描
    listChaptersMock.mockClear()
    await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `${cleanText}\n\n灵石：100块。`,
        chapterNumber: 1,
      },
      makeDeps({ readFileText, listChapters: listChaptersMock }),
    )
    expect(listChaptersMock).not.toHaveBeenCalled()
  })

  it("Issue #112 (#101): gate.check_mechanical 挂载只读 secrecy-locks.json（泄密阻断 + 损坏 Fail-Closed）且缺省章号不误触分章禁词", async () => {
    const cleanText = buildCleanChapterProse(10)
    const secrecyJson = JSON.stringify({
      schemaVersion: 1,
      locks: [
        {
          secretId: "sec-bloodline",
          title: "真龙血脉秘密",
          holders: ["林渊"],
          forbiddenWitnesses: ["苏砚秋"],
          triggerLexemes: ["真龙血脉"],
          plantedChapter: 3,
          status: "active",
        },
      ],
      updatedAt: "2026-12-29T00:00:00.000Z",
    })
    const invariantsJson = JSON.stringify({
      schemaVersion: 1,
      conservationRules: [],
      monotonicBoundRules: [],
      cooldownRules: [],
      chapterRangeProhibitions: [
        {
          id: "early-no-latin",
          name: "前10章禁拉丁字母",
          chapterRange: [1, 10],
          forbiddenTerms: ["量子"],
          forbidLatinLetters: true,
          severity: "P0",
        },
      ],
      updatedAt: "2026-12-29T00:00:00.000Z",
    })

    // 1) 同场景禁知见证人与秘密词共现 -> P0 阻断
    const leaked = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `${cleanText}\n\n苏砚秋皱眉望向他，低声追问真龙血脉的来历。`,
        chapterNumber: 12,
      },
      makeDeps({
        readFileText: async (path) => {
          if (path === "/proj/.novel/secrecy-locks.json") return secrecyJson
          throw new Error("ENOENT")
        },
      }),
    )
    expect(leaked.verdict).toBe("fail")
    expect(leaked.blockingGate).toBe("consistency")
    expect(
      leaked.gates.consistency.issues.some(
        (i) => i.severity === "error" && i.message.includes("[保密锁 sec-bloodline]"),
      ),
    ).toBe(true)

    // 2) secrecy-locks.json 损坏 -> Fail-Closed P0 阻断
    const corrupt = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: cleanText, chapterNumber: 12 },
      makeDeps({
        readFileText: async (path) => {
          if (path === "/proj/.novel/secrecy-locks.json") return "{bad-json"
          throw new Error("ENOENT")
        },
      }),
    )
    expect(corrupt.verdict).toBe("fail")
    expect(corrupt.blockingGate).toBe("consistency")
    expect(
      corrupt.gates.consistency.issues.some(
        (i) => i.severity === "error" && i.message.includes("信息差保密锁文件"),
      ),
    ).toBe(true)

    // 3) 缺省 chapterNumber 时不按第 1 章误触发 [1, 10] 分章禁词，也不误触发按章生效的保密锁
    const noChapterNum = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: `${cleanText}\n\n这是 A 级量子档案。苏砚秋追问真龙血脉。` },
      makeDeps({
        readFileText: async (path) => {
          if (path === "/proj/.novel/invariants.json") return invariantsJson
          if (path === "/proj/.novel/secrecy-locks.json") return secrecyJson
          throw new Error("ENOENT")
        },
      }),
    )
    expect(
      noChapterNum.gates.consistency.issues.some((i) => i.message.includes("early-no-latin")),
    ).toBe(false)
    expect(
      noChapterNum.gates.consistency.issues.some((i) => i.message.includes("[保密锁 sec-bloodline]")),
    ).toBe(false)
  })

  it("Issue #151: 时空护栏透传前章位置/时间锚点、缺省章号跳过且按 P0/P1 真严重度分流", async () => {
    const cleanText = buildCleanChapterProse(8)
    const topologyJson = JSON.stringify({
      schemaVersion: 1,
      locations: [
        { id: "loc-a", name: "青云宗", aliases: [] },
        { id: "loc-b", name: "黑风峡", aliases: [] },
      ],
      routes: [
        { from: "loc-a", to: "loc-b", travelHours: 48, bidirectional: true },
      ],
      injuryDebuffs: [
        {
          id: "inj-mild",
          character: "林渊",
          condition: "脚踝扭伤",
          startChapter: 5,
          minRecoveryHours: 24,
          combatPenalty: 0.2,
          resolved: false,
        },
      ],
      updatedAt: "2026-12-29T00:00:00.000Z",
    })
    const charStatesJson = JSON.stringify({
      schemaVersion: 1,
      characters: [
        {
          id: "char-1",
          characterName: "林渊",
          currentLocation: "青云宗",
          currentStatus: "正常",
          lastAppearedChapter: 4,
          stateHistory: [
            { chapterNumber: 4, location: "青云宗", status: "正常", summary: "在青云宗休整" },
          ],
        },
      ],
      updatedAt: "2026-12-29T00:00:00.000Z",
    })
    const prevChapterText = "第3天黄昏，林渊独自站在青云宗山门外。"

    const listChapters = vi.fn(async () => [
      { name: "ch04.md", path: "/proj/QM/chapters/ch04.md" },
    ])
    const readFileText = vi.fn(async (path: string) => {
      if (path === "/proj/.novel/world-topology.json") return topologyJson
      if (path === "/proj/.novel/character-states.json") return charStatesJson
      if (path === "/proj/QM/chapters/ch04.md") return prevChapterText
      throw new Error("ENOENT")
    })

    // 1) 跨章瞬移（前章青云宗 -> 本章瞬间在黑风峡）+ 跨章时间倒流（前章第3天 -> 本章第1天）触发 P0
    const teleportReport = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `${cleanText}\n\n第1天清晨，林渊现身黑风峡谷底。`,
        chapterNumber: 5,
      },
      makeDeps({ readFileText, listChapters }),
    )
    expect(teleportReport.verdict).toBe("fail")
    expect(teleportReport.blockingGate).toBe("consistency")
    expect(
      teleportReport.gates.consistency.issues.some((i) => i.message.includes("impossible_teleport")),
    ).toBe(true)
    expect(
      teleportReport.gates.consistency.issues.some((i) => i.message.includes("timeline_regression")),
    ).toBe(true)

    // 2) 仅触发 P1 轻伤勉强战斗（未跨城瞬移）-> 应落入 P1 anti_ai 警告而非阻断 P0 consistency
    const mildOnlyReport = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `${cleanText}\n\n第4天清晨，林渊在青云宗挥剑激战强敌。`,
        chapterNumber: 5,
      },
      makeDeps({ readFileText, listChapters }),
    )
    expect(
      mildOnlyReport.gates.consistency.issues.some((i) => i.message.includes("premature_injury_recovery")),
    ).toBe(false)
    expect(
      mildOnlyReport.gates.anti_ai.issues.some(
        (i) => i.severity === "warning" && i.message.includes("premature_injury_recovery"),
      ),
    ).toBe(true)

    // 3) 缺省 chapterNumber -> 干净跳过时空检查，不强转第 1 章误报
    const skippedReport = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `${cleanText}\n\n第1天清晨，林渊现身黑风峡挥剑激战。`,
      },
      makeDeps({ readFileText, listChapters }),
    )
    expect(
      skippedReport.gates.consistency.issues.some((i) => i.message.includes("[时空连续性")),
    ).toBe(false)
    expect(
      skippedReport.gates.anti_ai.issues.some((i) => i.message.includes("[时空连续性")),
    ).toBe(false)
  })

  it("Issue #151 P2: 合规检查正确透传 platform 与 customRedlines（支持入参及默认依赖回退）", async () => {
    const cleanText = buildCleanChapterProse(8)
    const sampleText = `${cleanText}\n\n黑曜秘社的人马涌入长街，头颅滚落血柱喷涌。`

    // 未指定 platform / customRedlines 时不命中番茄专属规则或自定义红线
    const baseline = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: sampleText, chapterNumber: 5 },
      makeDeps(),
    )
    expect(
      baseline.gates.consistency.issues.some((i) => i.message.includes("黑曜秘社") || i.evidence.includes("黑曜秘社")),
    ).toBe(false)
    expect(
      baseline.gates.anti_ai.issues.some((i) => i.message.includes("ctx-tomato-gore-strict")),
    ).toBe(false)

    // 透传 platform="tomato" + customRedlines=["黑曜秘社"]
    const strictReport = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: sampleText,
        chapterNumber: 5,
        platform: "tomato",
        customRedlines: ["黑曜秘社"],
      },
      makeDeps(),
    )
    expect(strictReport.verdict).toBe("fail")
    expect(strictReport.blockingGate).toBe("consistency")
    expect(
      strictReport.gates.consistency.issues.some(
        (i) => i.severity === "error" && i.evidence.includes("黑曜秘社"),
      ),
    ).toBe(true)
    expect(
      strictReport.gates.anti_ai.issues.some((i) => i.message.includes("ctx-tomato-gore-strict")),
    ).toBe(true)

    // 验证 readDefaultPlatform / readDefaultCustomRedlines 回退同样生效
    const fallbackReport = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: sampleText, chapterNumber: 5 },
      makeDeps({
        readDefaultPlatform: () => "tomato",
        readDefaultCustomRedlines: () => ["黑曜秘社"],
      }),
    )
    expect(
      fallbackReport.gates.consistency.issues.some((i) => i.evidence.includes("黑曜秘社")),
    ).toBe(true)
    expect(
      fallbackReport.gates.anti_ai.issues.some((i) => i.message.includes("ctx-tomato-gore-strict")),
    ).toBe(true)
  })

  it("Issue #153.1: 优先扫描 QM/chapters、前序章节有界并发 <= 8 且共享读盘引用命中缓存", async () => {
    clearPriorChapterInvariantCache()
    mockListDirectory.mockImplementation(async (dir: string) => {
      if (dir === "/proj/QM/chapters") {
        return [{ name: "ch01.md", path: "/proj/QM/chapters/ch01.md", is_dir: false }]
      }
      if (dir === "/proj/wiki/chapters") {
        return [{ name: "ch01.md", path: "/proj/wiki/chapters/ch01.md", is_dir: false }]
      }
      if (dir === "/proj/chapters") {
        return [{ name: "ch02.md", path: "/proj/chapters/ch02.md", is_dir: false }]
      }
      throw new Error("ENOENT")
    })

    const scanned = await listProjectFormalChaptersReadOnly("/proj")
    expect(scanned.map((item) => item.path)).toEqual([
      "/proj/QM/chapters/ch01.md",
      "/proj/wiki/chapters/ch01.md",
      "/proj/chapters/ch02.md",
    ])

    // 验证 16 章前序不变量扫描并发上界 <= 8 且二次调用直接命中缓存
    const cleanText = buildCleanChapterProse(8)
    const invariantsJson = JSON.stringify({
      schemaVersion: 1,
      conservationRules: [],
      monotonicBoundRules: [],
      cooldownRules: [
        {
          id: "cd-skill",
          name: "绝招冷却",
          triggerName: "碎星斩",
          minIntervalChapters: 3,
        },
      ],
      chapterRangeProhibitions: [],
      updatedAt: "2026-12-29T00:00:00.000Z",
    })
    const priorList = Array.from({ length: 16 }, (_, idx) => {
      const ch = idx + 1
      const numStr = String(ch).padStart(2, "0")
      return { name: `ch${numStr}.md`, path: `/proj/QM/chapters/ch${numStr}.md` }
    })

    let inFlight = 0
    let maxInFlight = 0
    const chapterReadCounts = new Map<string, number>()
    const sharedReadFileText = vi.fn(async (path: string) => {
      if (path === "/proj/.novel/invariants.json") return invariantsJson
      if (path.startsWith("/proj/QM/chapters/")) {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        chapterReadCounts.set(path, (chapterReadCounts.get(path) ?? 0) + 1)
        await new Promise((resolve) => setTimeout(resolve, 10))
        inFlight -= 1
        return path.endsWith("ch16.md") ? "林渊施展碎星斩击退强敌。" : "平静的日常过渡章节。"
      }
      throw new Error("ENOENT")
    })
    const listChapters = vi.fn(async () => priorList)

    const run1 = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: `${cleanText}\n\n林渊再次施展碎星斩。`, chapterNumber: 17 },
      makeDeps({ readFileText: sharedReadFileText, listChapters }),
    )
    expect(run1.gates.consistency.issues.some((i) => i.message.includes("cd-skill"))).toBe(true)
    expect(maxInFlight).toBeLessThanOrEqual(8)
    expect(maxInFlight).toBeGreaterThanOrEqual(2)

    const run2 = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: `${cleanText}\n\n林渊再次施展碎星斩。`, chapterNumber: 17 },
      makeDeps({ readFileText: sharedReadFileText, listChapters }),
    )
    expect(run2.gates.consistency.issues.some((i) => i.message.includes("cd-skill"))).toBe(true)
    for (const file of priorList) {
      expect(chapterReadCounts.get(file.path)).toBe(1)
    }
  })

  it("Issue #155.1: 零帧切章核验接入 gate.check_mechanical（无缝通过 / 位置时辰悬念硬切 P0 / 复读回顾 P1 / 跳时豁免 / 首章或缺失跳过）", async () => {
    const cleanTail = buildCleanChapterProse(8)
    const prevChapter = `${cleanTail}\n\n第3天深夜，林渊留在青云宗密室，手中紧握长剑，剑锋已至咽喉！`

    const listChapters = vi.fn(async () => [
      { name: "ch05.md", path: "/proj/QM/chapters/ch05.md" },
    ])
    const readFileText = vi.fn(async (path: string) => {
      if (path === "/proj/QM/chapters/ch05.md") return prevChapter
      throw new Error("ENOENT")
    })

    // 1) 无缝衔接 -> PASS，无零帧问题
    const seamless = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `林渊在青云宗密室闪身避开剑锋，反手举着长剑挡下突袭。\n\n${cleanTail}`,
        chapterNumber: 6,
        characterNames: ["林渊"],
      },
      makeDeps({ readFileText, listChapters }),
    )
    expect(seamless.zeroFrameSeam?.passed).toBe(true)
    expect(seamless.zeroFrameSeam?.findings).toEqual([])
    expect(seamless.gates.consistency.issues.some((i) => i.message.includes("[零帧衔接"))).toBe(false)

    // 2) 无过渡位置/时辰/悬念硬切 -> P0 consistency 阻断
    const brokenSeam = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `第1天正午，掌柜陈二坐在黑风峡客栈柜台后悠闲擦碗。\n\n${cleanTail}`,
        chapterNumber: 6,
        characterNames: ["林渊", "陈二"],
      },
      makeDeps({ readFileText, listChapters }),
    )
    expect(brokenSeam.verdict).toBe("fail")
    expect(brokenSeam.blockingGate).toBe("consistency")
    expect(brokenSeam.zeroFrameSeam?.passed).toBe(false)
    expect(
      brokenSeam.gates.consistency.issues.some(
        (i) => i.severity === "error" && i.message.includes("[零帧衔接 time_anchor_discontinuity]"),
      ),
    ).toBe(true)
    expect(
      brokenSeam.gates.consistency.issues.some(
        (i) => i.severity === "error" && i.message.includes("[零帧衔接 cliffhanger_drop]"),
      ),
    ).toBe(true)

    // 3) 显式跳时「三日后」豁免位置/时辰/悬念断层
    const timeSkipOk = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `三日后，正午阳光透过窗格，陈二坐在黑风峡客栈擦碗。\n\n${cleanTail}`,
        chapterNumber: 6,
        characterNames: ["林渊", "陈二"],
      },
      makeDeps({ readFileText, listChapters }),
    )
    expect(timeSkipOk.zeroFrameSeam?.summary.hasTransitionCue).toBe(true)
    expect(timeSkipOk.zeroFrameSeam?.passed).toBe(true)
    expect(timeSkipOk.gates.consistency.issues.some((i) => i.message.includes("[零帧衔接"))).toBe(false)

    // 4) 显式 previousChapterContent + 上章回顾/原句复读（compact 模式透传指标与 P1 warning）
    const prevEchoTail = "青石巷口灯火尽灭，陈砚把染血的铜钥匙死死按进袖袋深处。"
    const echoCompact = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `上章回顾：${prevEchoTail}\n\n${cleanTail}`,
        chapterNumber: 6,
        previousChapterContent: prevEchoTail,
        detailLevel: "compact",
      },
      makeDeps(),
    )
    expect(echoCompact.zeroFrameSeam?.findings.some((f) => f.code === "meta_recap_opening")).toBe(true)
    expect(echoCompact.zeroFrameSeam?.findings.some((f) => f.code === "verbatim_tail_echo")).toBe(true)
    expect(echoCompact.metricsSummary.zeroFrameSeamFindingCount).toBeGreaterThanOrEqual(2)
    expect(echoCompact.issues.some((i) => i.priority === "P1" && i.message.includes("[零帧衔接 meta_recap_opening]"))).toBe(true)

    // 5) 第 1 章、缺失上一章或显式 includeSeamCheck=false 时优雅跳过
    const ch1 = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: cleanTail, chapterNumber: 1 },
      makeDeps({ readFileText, listChapters }),
    )
    expect(ch1.zeroFrameSeam).toBeUndefined()

    const missingPrev = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: cleanTail, chapterNumber: 20 },
      makeDeps({ readFileText, listChapters }),
    )
    expect(missingPrev.zeroFrameSeam).toBeUndefined()

    const optedOut = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `第1天正午，掌柜陈二坐在黑风峡客栈。\n\n${cleanTail}`,
        chapterNumber: 6,
        includeSeamCheck: false,
      },
      makeDeps({ readFileText, listChapters }),
    )
    expect(optedOut.zeroFrameSeam).toBeUndefined()
  })

  it("Issue #155.2: gate.check_mechanical 端到端加载 LoadoutSlot / PoolIsolation / CurrencyFx 与 resource-ledger.json 核验", async () => {
    const cleanText = buildCleanChapterProse(8)
    const invariantsJson = JSON.stringify({
      schemaVersion: 1,
      conservationRules: [],
      monotonicBoundRules: [],
      cooldownRules: [],
      chapterRangeProhibitions: [],
      loadoutSlotRules: [
        {
          id: "loadout-gear",
          name: "主角装备槽位",
          character: "林渊",
          maxSlots: 2,
          trackedItems: ["青霜剑", "玄铁盾", "烈火印", "寒玉佩"],
          enforceCarriedState: true,
        },
      ],
      poolIsolationRules: [
        {
          id: "pool-sect-personal",
          name: "公私双池隔离",
          pools: [
            { poolId: "personal", name: "个人私账", aliases: ["私账"] },
            { poolId: "sect", name: "宗门公库", aliases: ["公库"] },
          ],
          authorizedTransferPhrases: ["经长老批准划转"],
        },
      ],
      currencyFxTables: [
        {
          id: "fx-realm",
          name: "灵石银两汇率表",
          baseCurrency: "银两",
          currencies: [
            { currency: "银两", aliases: ["银子"], rateToBase: 1 },
            { currency: "灵石", rateToBase: 100 },
          ],
          relativeTolerance: 0.005,
        },
      ],
      updatedAt: "2026-12-29T00:00:00.000Z",
    })
    const ledgerJson = JSON.stringify({
      entries: [
        {
          item: "寒玉佩",
          currentHolder: "林渊",
          holderEntityId: "林渊",
          locationNote: "镖局库房",
          itemState: "stowed",
          acquiredChapter: 1,
          transferHistory: [],
        },
      ],
      lastUpdated: "2026-12-29T00:00:00.000Z",
    })

    const readFileText = async (path: string) => {
      if (path === "/proj/.novel/invariants.json") return invariantsJson
      if (path === "/proj/.novel/resource-ledger.json") return ledgerJson
      throw new Error("ENOENT")
    }

    // 1) 三类规则同时违规 -> P0 consistency 精准阻断
    const badText = [
      cleanText,
      "危急关头，林渊随手祭出寒玉佩护体。",
      "随后他私自挪用宗门公库资金填补个人私账。",
      "账房将 3 枚灵石折算成 500 两银子入账。",
    ].join("\n")
    const badReport = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: badText, chapterNumber: 12 },
      makeDeps({ readFileText }),
    )
    expect(badReport.verdict).toBe("fail")
    expect(badReport.blockingGate).toBe("consistency")
    const consistencyMsgs = badReport.gates.consistency.issues.map((i) => i.message)
    expect(consistencyMsgs.some((m) => m.includes("[不变量 loadout-gear]") && m.includes("寒玉佩"))).toBe(true)
    expect(consistencyMsgs.some((m) => m.includes("[不变量 pool-sect-personal]"))).toBe(true)
    expect(consistencyMsgs.some((m) => m.includes("[不变量 fx-realm]"))).toBe(true)

    // 2) 合规文本（先取回寒玉佩 + 显式审批划转 + 汇率准确）-> 无不变量错误
    const goodText = [
      cleanText,
      "林渊先从镖局库房取回寒玉佩，再祭出寒玉佩护体。",
      "经长老批准划转后，财务从宗门公库拨付 300 两转入林渊个人私账。",
      "账房将 3 枚灵石折算成 300 两银子入账。",
    ].join("\n")
    const goodReport = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: goodText, chapterNumber: 12 },
      makeDeps({ readFileText }),
    )
    expect(goodReport.gates.consistency.issues.some((i) => i.message.includes("[不变量"))).toBe(false)

    // 3) 非 ENOENT 读取 resource-ledger.json 失败时记录 logger.warn（绝不静默吞错），其余不变量仍正常执行
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    const ioErrReport = await runMechanicalGateForMcp(
      {
        projectPath: "/proj",
        text: `${cleanText}\n账房将 2 枚灵石折算成 500 两银子入账。`,
        chapterNumber: 12,
      },
      makeDeps({
        readFileText: async (path: string) => {
          if (path === "/proj/.novel/invariants.json") return invariantsJson
          if (path === "/proj/.novel/resource-ledger.json") throw new Error("EACCES: permission denied")
          throw new Error("ENOENT")
        },
      }),
    )
    expect(warnSpy).toHaveBeenCalledWith(
      "mcp:mechanical-gate",
      expect.stringContaining("resource-ledger.json"),
      expect.objectContaining({ projectPath: "/proj" }),
    )
    expect(ioErrReport.gates.consistency.issues.some((i) => i.message.includes("[不变量 fx-realm]"))).toBe(true)
    warnSpy.mockRestore()
  })

  it("Issue #184 F-01: prior chapter cache invalidates immediately when FileNode mtime_ms or getFileModifiedTime changes within TTL", async () => {
    clearPriorChapterInvariantCache()
    const cleanText = buildCleanChapterProse(8)
    const invariantsJson = JSON.stringify({
      schemaVersion: 1,
      conservationRules: [],
      monotonicBoundRules: [
        {
          id: "mono-gold",
          name: "灵石单调不减",
          metricKey: "灵石",
          unit: "块",
          monotonic: "non_decreasing",
        },
      ],
      cooldownRules: [],
      chapterRangeProhibitions: [],
      updatedAt: "2026-12-29T00:00:00.000Z",
    })

    // 1) 通过 listDirectory 返回的 FileNode.mtime_ms 检测前章修改并立即失效缓存
    let ch1Mtime = 1700000001000
    let ch1Text = "林渊清点储物袋，灵石共计100块。"
    let ch1Reads = 0
    mockListDirectory.mockImplementation(async (dir: string) => {
      if (dir === "/proj/QM/chapters") {
        return [{ name: "ch01.md", path: "/proj/QM/chapters/ch01.md", is_dir: false, mtime_ms: ch1Mtime }]
      }
      throw new Error("ENOENT")
    })
    const sharedReadFileText = vi.fn(async (path: string) => {
      if (path === "/proj/.novel/invariants.json") return invariantsJson
      if (path === "/proj/QM/chapters/ch01.md") {
        ch1Reads += 1
        return ch1Text
      }
      throw new Error("ENOENT")
    })

    const r1 = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: `${cleanText}\n\n他再看一眼，灵石只剩50块。`, chapterNumber: 2 },
      makeDeps({ readFileText: sharedReadFileText }),
    )
    expect(r1.gates.consistency.issues.some((i) => i.message.includes("mono-gold"))).toBe(true)
    expect(ch1Reads).toBe(1)

    // 同 mtime 命中缓存，不重复读盘
    const r2 = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: `${cleanText}\n\n他再看一眼，灵石只剩50块。`, chapterNumber: 2 },
      makeDeps({ readFileText: sharedReadFileText }),
    )
    expect(r2.gates.consistency.issues.some((i) => i.message.includes("mono-gold"))).toBe(true)
    expect(ch1Reads).toBe(1)

    // 前章编辑保存（mtime_ms 变化），60s TTL 内必须立即失效并重读最新内容
    ch1Mtime = 1700000005000
    ch1Text = "林渊清点储物袋，灵石共计40块。"
    const r3 = await runMechanicalGateForMcp(
      { projectPath: "/proj", text: `${cleanText}\n\n他再看一眼，灵石已有50块。`, chapterNumber: 2 },
      makeDeps({ readFileText: sharedReadFileText }),
    )
    expect(ch1Reads).toBe(2)
    expect(r3.gates.consistency.issues.some((i) => i.message.includes("mono-gold"))).toBe(false)

    // 2) 自定义 listChapters 不带 mtime_ms 时，通过 getFileModifiedTime 同样立即感知变更
    clearPriorChapterInvariantCache()
    let statMtime = 1700000100000
    let customCh1Text = "林渊清点储物袋，灵石共计100块。"
    let customReads = 0
    mockGetFileModifiedTime.mockImplementation(async () => statMtime)
    const customListChapters = vi.fn(async () => [
      { name: "ch01.md", path: "/proj/QM/chapters/ch01.md" },
    ])
    const customRead = vi.fn(async (path: string) => {
      if (path === "/proj/.novel/invariants.json") return invariantsJson
      if (path === "/proj/QM/chapters/ch01.md") {
        customReads += 1
        return customCh1Text
      }
      throw new Error("ENOENT")
    })
    try {
      const c1 = await runMechanicalGateForMcp(
        { projectPath: "/proj", text: `${cleanText}\n\n灵石只剩50块。`, chapterNumber: 2 },
        makeDeps({ readFileText: customRead, listChapters: customListChapters }),
      )
      expect(c1.gates.consistency.issues.some((i) => i.message.includes("mono-gold"))).toBe(true)
      expect(customReads).toBe(1)

      // 同 mtime 命中缓存
      await runMechanicalGateForMcp(
        { projectPath: "/proj", text: `${cleanText}\n\n灵石只剩50块。`, chapterNumber: 2 },
        makeDeps({ readFileText: customRead, listChapters: customListChapters }),
      )
      expect(customReads).toBe(1)

      // getFileModifiedTime 变更后立即重读
      statMtime = 1700000200000
      customCh1Text = "林渊清点储物袋，灵石共计30块。"
      const c3 = await runMechanicalGateForMcp(
        { projectPath: "/proj", text: `${cleanText}\n\n灵石已有50块。`, chapterNumber: 2 },
        makeDeps({ readFileText: customRead, listChapters: customListChapters }),
      )
      expect(customReads).toBe(2)
      expect(c3.gates.consistency.issues.some((i) => i.message.includes("mono-gold"))).toBe(false)
    } finally {
      mockGetFileModifiedTime.mockReset()
      mockGetFileModifiedTime.mockImplementation(async () => {
        throw new Error("no tauri runtime")
      })
    }
  })

  it("#171.1a 委托 unified-mechanical-gate 后保持 compact/full 协议与 P0 > P1 > P2 优先级完全兼容", async () => {
    const invariantsJson = JSON.stringify({
      version: "1.0",
      chapterRangeProhibitions: [
        {
          id: "delegation-ban",
          name: "前10章禁用禁忌玉符",
          forbiddenTerms: ["禁忌玉符"],
          chapterRange: [1, 10],
          severity: "P0",
        },
      ],
    })
    const text = `${buildCleanChapterProse(20)}\n\n他忽然取出禁忌玉符。`
    const deps = makeDeps({
      readFileText: async (path) => {
        if (path.endsWith("/.novel/invariants.json")) return invariantsJson
        throw new Error("ENOENT")
      },
    })
    const full = await runMechanicalGateForMcp(
      { projectPath: "/proj", text, chapterNumber: 3, detailLevel: "full" },
      deps,
    )
    const compact = await runMechanicalGateForMcp(
      { projectPath: "/proj", text, chapterNumber: 3, detailLevel: "compact" },
      deps,
    )
    expect(full.blockingGate).toBe("consistency")
    expect(compact.blockingGate).toBe("consistency")
    expect(full.verdict).toBe("fail")
    expect(compact.verdict).toBe("fail")
    expect(full.gates.quality.status).toBe("pending")
    expect(compact.summary.p2Status).toBe("pending")
    expect(compact.issues.some((i) => i.message.includes("delegation-ban"))).toBe(true)
  })
})
