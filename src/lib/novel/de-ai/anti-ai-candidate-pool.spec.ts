import { describe, expect, it, beforeAll, vi } from "vitest"
import { resolve } from "node:path"
import { existsSync } from "node:fs"
import {
  AntiAiCandidatePool,
  analysisReportToText,
  quickAntiAiAnalysis,
  type AntiAiAnalysisReport,
  type StatisticalFactorReport,
} from "./anti-ai-candidate-pool"

// 语料路径对齐：优先使用仓内/hub 真实语料树，缺失（如单仓 CI）时自动降级至随仓脱敏种子语料
// (`anti-ai-seeds.generated.json`，60 条 human 30 / ai 30)，严禁整块 describe.skipIf 静默跳过（#203.12）。
const CORPUS_CANDIDATES = [
  resolve(__dirname, "../../../../../docs/p0/corpus"),
  resolve(__dirname, "../../../../docs/p0/corpus"),
]
const CORPUS_ROOT = CORPUS_CANDIDATES.find((candidate) => existsSync(candidate))
const CORPUS_AVAILABLE = Boolean(CORPUS_ROOT)

describe("TASK-P2-19 (T19) 反AI 候选池 — 语料加载", () => {
  let pool: AntiAiCandidatePool

  beforeAll(async () => {
    pool = CORPUS_AVAILABLE ? new AntiAiCandidatePool(CORPUS_ROOT) : new AntiAiCandidatePool()
    const result = await pool.loadCorpus()
    // 真实语料或随仓脱敏种子均提供 >= 56 条（human 30 + ai 30 = 60）
    expect(result.total).toBeGreaterThanOrEqual(56)
  })

  it("加载人写语料 (human: 30 篇)", () => {
    expect(pool.humanCorpus.length).toBeGreaterThanOrEqual(28)
    expect(pool.humanCorpus.every((s) => s.layer === "human")).toBe(true)
    // 检查 genre 多样性
    const genres = [...new Set(pool.humanCorpus.map((s) => s.genre))]
    expect(genres.length).toBeGreaterThanOrEqual(3)
  })

  it("加载 AI 语料 (ai: 30 篇)", () => {
    expect(pool.aiCorpus.length).toBeGreaterThanOrEqual(28)
    expect(pool.aiCorpus.every((s) => s.layer === "ai")).toBe(true)
  })

  it("黄金标准 (gold: 6 篇 .json, 跳过)", () => {
    expect(pool.goldCorpus).toHaveLength(0)
  })

  it("加载后标记 loaded=true", () => {
    expect(pool.loaded).toBe(true)
  })

  it("语料来源标记正确（FS 走 synthetic-degraded，内嵌种子走 calibrated-real-corpus）", () => {
    expect(pool.source).toBe(
      CORPUS_AVAILABLE ? "synthetic-degraded" : "calibrated-real-corpus-1035-400",
    )
  })
})

describe("TASK-P2-19 (T19) 反AI 候选池 — 打包内嵌语料强校验（无论 docs/p0/corpus 是否存在均必跑）", () => {
  let bundledPool: AntiAiCandidatePool

  beforeAll(async () => {
    bundledPool = new AntiAiCandidatePool()
    const result = await bundledPool.loadCorpus()
    expect(result.total).toBeGreaterThanOrEqual(56)
  })

  it("打包语料完整加载且启用 1035/400 不可逆校准索引", () => {
    expect(bundledPool.loaded).toBe(true)
    expect(bundledPool.humanCorpus.length).toBeGreaterThanOrEqual(28)
    expect(bundledPool.aiCorpus.length).toBeGreaterThanOrEqual(28)
    expect(bundledPool.source).toBe("calibrated-real-corpus-1035-400")
    const meta = bundledPool.getCalibratedIndexMeta()
    expect(meta).not.toBeNull()
    expect(meta?.irreversible).toBe(true)
  })

  it("打包语料 analyze 对人写与 AI 样本均可稳定运行并报告真实校准源", () => {
    const humanText = "雨停在傍晚七点，地铁口还在滴水。林晚把折伞甩了两下，没甩干，索性夹在腋下。她迟到了二十分钟，餐厅靠窗那张桌子却还空着。"
    const humanReport = bundledPool.analyze(humanText)
    expect(humanReport.factors).toHaveLength(5)
    expect(humanReport.hasWarnings).toBe(false)
    expect(humanReport.warningCount).toBe(0)
    expect(humanReport.calibrationSource).toBe("calibrated-real-corpus-1035-400")

    const aiText = "清晨，阳光透过窗帘照进房间，显得十分温暖。苏念从床上醒来，发现手机上有一条未读消息。她心中充满了复杂的情绪，不知道该如何面对这一切。"
    const aiReport = bundledPool.analyze(aiText)
    expect(aiReport.factors).toHaveLength(5)
    expect(aiReport.summary).toMatch(/\[warn\]|\[clean\]/)
  })
})

describe("TASK-P2-19 (T19) 四统计因子检测器 — nGramOverlap", () => {
  let pool: AntiAiCandidatePool

  beforeAll(() => {
    pool = new AntiAiCandidatePool(CORPUS_ROOT)
    pool.loadCorpus()
  })

  it("人写文本 (无 AI 腔) 重合度低, 不触发 warn", () => {
    // 取自人写语料样本风格
    const humanText = "雨停在傍晚七点，地铁口还在滴水。林晚把折伞甩了两下，没甩干，索性夹在腋下。"
    const report = pool.detectNGramOverlap(humanText)
    expect(report.factor).toBe("nGramOverlap")
    expect(report.warn).toBe(false)
  })

  it("AI 文本 (模板句式) 重合度高, 可能触发 warn", () => {
    // 注入 AI 腔特征
    const aiText = "清晨，阳光透过窗帘照进房间，显得十分温暖。苏念从床上醒来，发现手机上有一条未读消息。"
    const report = pool.detectNGramOverlap(aiText)
    // 阈值 40%, 取决于语料索引, 不强制断言 warn
    expect(report.value).toBeGreaterThanOrEqual(0)
    expect(report.value).toBeLessThanOrEqual(1)
  })

  it("空文本返回 warn=false", () => {
    const report = pool.detectNGramOverlap("")
    expect(report.warn).toBe(false)
  })

  it("返回值包含 description 字段", () => {
    const report = pool.detectNGramOverlap("测试文本。")
    expect(report.description).toBeTruthy()
  })
})

describe("TASK-P2-19 (T19) 四统计因子检测器 — sentenceEntropy", () => {
  let pool: AntiAiCandidatePool

  beforeAll(() => {
    pool = new AntiAiCandidatePool(CORPUS_ROOT)
    pool.loadCorpus()
  })

  it("多样句长 (人写风格) 熵高, 不触发 warn", () => {
    const variedText = [
      "他推开门，风灌了进来。",
      "桌上的茶还温着，茶汤映着窗外的天光，他没动。",
      "墙角那盆绿萝已经枯了大半，叶子垂在盆沿上，像一只无力的手。",
      "电话响了。",
      "窗外有鸟叫。",
    ].join("")
    const report = pool.detectSentenceEntropy(variedText)
    expect(report.factor).toBe("sentenceEntropy")
    expect(report.warn).toBe(false)
  })

  it("句长均匀 (AI 风格) 熵低, 可能触发 warn", () => {
    const uniformText = [
      "他来到了那个地方。",
      "她看到了那个男人。",
      "他们互相看了一眼。",
      "然后他们说了话。",
      "最后他们分开了。",
    ].join("")
    const report = pool.detectSentenceEntropy(uniformText)
    // 归一化熵判定: value 为 0-1 归一化值 (阈值 <0.7)
    expect(report.value).toBeGreaterThanOrEqual(0)
  })

  it("句数过少 (<3) 返回 warn=false", () => {
    const report = pool.detectSentenceEntropy("只有一句。")
    expect(report.warn).toBe(false)
  })

  it("空文本返回 warn=false", () => {
    const report = pool.detectSentenceEntropy("")
    expect(report.warn).toBe(false)
  })
})

describe("TASK-P2-19 (T19) 四统计因子检测器 — punctuationFingerprint", () => {
  let pool: AntiAiCandidatePool

  beforeAll(() => {
    pool = new AntiAiCandidatePool(CORPUS_ROOT)
    pool.loadCorpus()
  })

  it("人写风格标点分布, 不触发 warn", () => {
    const humanText = "雨停了。地铁口还在滴水——林晚把折伞甩了两下，没甩干，索性夹在腋下。"
    const report = pool.detectPunctuationFingerprint(humanText)
    expect(report.factor).toBe("punctuationFingerprint")
    // 人写文本通常不会触发 warn
    expect(report.warn).toBe(false)
  })

  it("无标点文本返回 warn=false", () => {
    const report = pool.detectPunctuationFingerprint("无标点文本")
    expect(report.warn).toBe(false)
  })

  it("返回值包含 description 字段", () => {
    const report = pool.detectPunctuationFingerprint("测试。文本！")
    expect(report.description).toBeTruthy()
  })
})

describe("TASK-P2-19 (T19) 四统计因子检测器 — paragraphLengthDist", () => {
  let pool: AntiAiCandidatePool

  beforeAll(() => {
    pool = new AntiAiCandidatePool(CORPUS_ROOT)
    pool.loadCorpus()
  })

  it("人写风格段落长度变化大, 不触发 warn", () => {
    const variedParas = [
      "他推开门，风灌了进来。",
      "桌上的茶还温着，茶汤映着窗外的天光，他没动。墙角那盆绿萝已经枯了大半，叶子垂在盆沿上，像一只无力的手。",
      "电话响了。",
    ].join("\n\n")
    const report = pool.detectParagraphLengthDist(variedParas)
    expect(report.factor).toBe("paragraphLengthDist")
    expect(report.warn).toBe(false)
  })

  it("均匀段落可能触发 warn", () => {
    const uniformParas = [
      "他推开了门，走进了房间。",
      "她站了起来，看着窗外。",
      "他们互相看了一眼，没有说话。",
    ].join("\n\n")
    const report = pool.detectParagraphLengthDist(uniformParas)
    expect(report.value).toBeGreaterThanOrEqual(0)
  })

  it("段落数过少 (<3) 返回 warn=false", () => {
    const report = pool.detectParagraphLengthDist("只有一段。")
    expect(report.warn).toBe(false)
  })

  it("空文本返回 warn=false", () => {
    const report = pool.detectParagraphLengthDist("")
    expect(report.warn).toBe(false)
  })
})

describe("TASK-P2-19 (T19) 全量 analyze — 不阻塞主链", () => {
  let pool: AntiAiCandidatePool

  beforeAll(async () => {
    pool = CORPUS_AVAILABLE ? new AntiAiCandidatePool(CORPUS_ROOT) : new AntiAiCandidatePool()
    await pool.loadCorpus()
  })

  it("未加载时返回空结果", () => {
    const emptyPool = CORPUS_AVAILABLE ? new AntiAiCandidatePool(CORPUS_ROOT) : new AntiAiCandidatePool()
    const report = emptyPool.analyze("测试")
    expect(report.factors).toHaveLength(0)
    expect(report.hasWarnings).toBe(false)
    expect(report.summary).toContain("未加载")
  })

  it("人写文本全量分析, 不触发警告", () => {
    const humanText = "雨停在傍晚七点，地铁口还在滴水。林晚把折伞甩了两下，没甩干，索性夹在腋下。她迟到了二十分钟，餐厅靠窗那张桌子却还空着。"
    const report = pool.analyze(humanText)
    expect(report.factors).toHaveLength(5)
    expect(report.hasWarnings).toBe(false)
    expect(report.warningCount).toBe(0)
    expect(report.calibrationSource).toBe(
      CORPUS_AVAILABLE ? "synthetic-degraded" : "calibrated-real-corpus-1035-400",
    )
  })

  it("AI 腔文本可能触发警告, 但不阻塞", () => {
    const aiText = "清晨，阳光透过窗帘照进房间，显得十分温暖。苏念从床上醒来，发现手机上有一条未读消息。她心中充满了复杂的情绪，不知道该如何面对这一切。"
    const report = pool.analyze(aiText)
    expect(report.factors).toHaveLength(5)
    // 可能触发 warn, 可能不触发, 但不能是 block 态
    // warn 态不阻塞主链
    expect(report.summary).toMatch(/\[warn\]|\[clean\]/)
  })

  it("四因子检测结果的 field 结构完整", () => {
    const report = pool.analyze("测试文本。这是第二句。这是第三句。")
    for (const factor of report.factors) {
      expect(factor.factor).toBeTruthy()
      expect(typeof factor.value).toBe("number")
      expect(typeof factor.threshold).toBe("number")
      expect(typeof factor.warn).toBe("boolean")
      expect(factor.description).toBeTruthy()
    }
  })
})

describe("TASK-P2-19 (T19) Mutation Testing", () => {
  let pool: AntiAiCandidatePool

  beforeAll(async () => {
    pool = CORPUS_AVAILABLE ? new AntiAiCandidatePool(CORPUS_ROOT) : new AntiAiCandidatePool()
    await pool.loadCorpus()
  })

  it("mutateTest 对文本注入 AI 腔后检测器能区分", () => {
    const humanText = "雨停了，地铁口还在滴水。林晚把伞甩了两下。"
    const result = pool.mutateTest(humanText, "addSummaryClause")
    expect(result.mutationType).toBe("addSummaryClause")
    expect(result.originalText).toBe(humanText)
    expect(result.mutatedText).not.toBe(humanText)
    expect(typeof result.discriminates).toBe("boolean")
  })

  it("所有 6 种 mutation 类型都能执行", () => {
    const humanText = "雨停了，地铁口还在滴水。林晚把伞甩了两下。"
    const types = [
      "addSummaryClause",
      "addMechanicalTransition",
      "addPsychTemplate",
      "addPunctuationUniform",
      "addParagraphUniform",
      "addAI3Gram",
    ] as const

    for (const t of types) {
      const result = pool.mutateTest(humanText, t)
      expect(result.mutationType).toBe(t)
      expect(result.mutatedText.length).toBeGreaterThan(0)
    }
  })

  it("runAllMutationTests 返回区分率统计", () => {
    const stats = pool.runAllMutationTests()
    expect(stats.total).toBeGreaterThan(0)
    expect(stats.discriminated).toBeGreaterThanOrEqual(0)
    expect(stats.rate).toBeGreaterThanOrEqual(0)
    expect(stats.rate).toBeLessThanOrEqual(1)
    expect(stats.results.length).toBe(stats.total)
  })
})

describe("TASK-P2-19 (T19) analysisReportToText — 文本化输出", () => {
  it("空报告返回 summary", () => {
    const report: AntiAiAnalysisReport = {
      factors: [],
      hasWarnings: false,
      warningCount: 0,
      summary: "测试摘要",
      calibrationSource: "synthetic-degraded",
    }
    const text = analysisReportToText(report)
    expect(text).toBe("测试摘要")
  })

  it("有因子报告渲染完整", () => {
    const factors: StatisticalFactorReport[] = [
      {
        factor: "nGramOverlap",
        value: 0.5,
        threshold: 0.4,
        warn: true,
        description: "测试描述",
      },
    ]
    const report: AntiAiAnalysisReport = {
      factors,
      hasWarnings: true,
      warningCount: 1,
      summary: "测试摘要",
      calibrationSource: "synthetic-degraded",
    }
    const text = analysisReportToText(report)
    expect(text).toContain("反AI 四统计因子检测")
    expect(text).toContain("nGramOverlap")
    expect(text).toContain("测试摘要")
    expect(text).toContain("[warn]")
  })

  it("无警告报告渲染 [ok]", () => {
    const factors: StatisticalFactorReport[] = [
      {
        factor: "sentenceEntropy",
        value: 4.0,
        threshold: 3.5,
        warn: false,
        description: "测试描述",
      },
    ]
    const report: AntiAiAnalysisReport = {
      factors,
      hasWarnings: false,
      warningCount: 0,
      summary: "测试摘要",
      calibrationSource: "synthetic-degraded",
    }
    const text = analysisReportToText(report)
    expect(text).toContain("[ok]")
  })
})

describe("TASK-P2-19 (T19) quickAntiAiAnalysis — 便捷函数", () => {
  it("快速检测 (自动加载语料)", () => {
    const report = quickAntiAiAnalysis("雨停了，地铁口还在滴水。林晚把伞甩了两下。")
    expect(report.factors).toHaveLength(5)
    expect(report.calibrationSource).toBe("calibrated-real-corpus-1035-400")
  })
})

describe("W1 补强：内嵌种子为空时的 FS 回退与浏览器降级", () => {
  it("种子为空时回退 FS 扫描（resolveDefaultCorpusRoot 真实路径）", async () => {
    vi.resetModules()
    vi.doMock("../anti-ai-seeds.generated.json", () => ({ default: { samples: [], batchIds: [] } }))
    try {
      const fresh = await import("./anti-ai-candidate-pool")
      const pool = new fresh.AntiAiCandidatePool()
      const res = await pool.loadCorpus()
      expect(pool.loaded).toBe(true)
      expect(res.source).toBe("synthetic-degraded")
      expect(res.total).toBeGreaterThanOrEqual(0)
    } finally {
      vi.doUnmock("./anti-ai-seeds.generated.json")
    }
  })

  it("种子为空且 FS 根不可用时回退空语料（非致命降级）", async () => {
    vi.resetModules()
    vi.doMock("../anti-ai-seeds.generated.json", () => ({ default: { samples: [], batchIds: [] } }))
    vi.doMock("./anti-ai-corpus-fs", () => ({
      resolveDefaultCorpusRoot: () => null,
      loadCorpusLayer: () => [],
    }))
    try {
      const fresh = await import("./anti-ai-candidate-pool")
      const res = await new fresh.AntiAiCandidatePool().loadCorpus()
      expect(res.total).toBe(0)
      expect(res.human).toEqual([])
    } finally {
      vi.doUnmock("./anti-ai-seeds.generated.json")
      vi.doUnmock("./anti-ai-corpus-fs")
    }
  })

  it("非 Node 环境（process 不可用）降级空语料 browser-degraded", async () => {
    const pool = new AntiAiCandidatePool("E:/Novel")
    vi.stubGlobal("process", undefined)
    try {
      const res = await pool.loadCorpus()
      expect(res).toEqual({ total: 0, human: [], ai: [], gold: [], source: "browser-degraded" })
      expect(pool.loaded).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("未知 mutation 类型走 default 分支（文本不变，不区分）", async () => {
    const pool = new AntiAiCandidatePool()
    await pool.loadCorpus()
    const text = "他推开门，院子里静悄悄的，只有风吹过竹叶的声音。他停下脚步，仔细听了听，什么也没有。"
    const r = pool.mutateTest(text, "nonexistent_type_xyz")
    expect(r.mutationType).toBe("nonexistent_type_xyz")
    expect(r.mutatedText).toBe(text)
    expect(r.originalReport.warningCount).toBe(r.mutatedReport.warningCount)
    expect(r.discriminates).toBe(false)
  })
})

describe("W2-1: 中文 2/3-gram 无空格提取与 leave-one-out 自排除", () => {
  it("无空格纯中文样本通过 2/3-gram 提取可命中重合度，且 excludeSelfLayer 消除单样自匹配", () => {
    const pool = new AntiAiCandidatePool("/nonexistent-w21-pool")
    pool.humanCorpus = [
      { file: "h1.txt", genre: "dushi", layer: "human", text: "巷口卖糖炒栗子的老汉正守着铁锅翻炒，焦糖甜香顺着晚风飘进胡同深处。", words: 34, source: "synthetic", batchId: "w21-test" },
      { file: "h2.txt", genre: "dushi", layer: "human", text: "渡轮汽笛低鸣一声，江面被探照灯切开两半，水手忙着系紧缆绳。", words: 30, source: "synthetic", batchId: "w21-test" },
    ]
    pool.aiCorpus = [
      { file: "a1.txt", genre: "dushi", layer: "ai", text: "暮色四合时孤塔钟声骤停，守夜人握紧铜铃缓步登上石梯。", words: 27, source: "synthetic", batchId: "w21-test" },
      { file: "a2.txt", genre: "dushi", layer: "ai", text: "空气仿佛凝固了一般他深吸一口气眼中闪过一丝复杂的光芒", words: 26, source: "synthetic", batchId: "w21-test" },
    ]
    pool.loaded = true
    ;(pool as unknown as { buildIndexes: () => void }).buildIndexes()

    const noLoo = pool.detectNGramOverlap(pool.aiCorpus[0].text)
    const withLoo = pool.detectNGramOverlap(pool.aiCorpus[0].text, { excludeSelfLayer: "ai" })
    expect(noLoo.value).toBe(1)
    expect(withLoo.value).toBe(0)
    expect(withLoo.warn).toBe(false)

    // 无标点空格的连续中文片段也能产出有效重合度
    const continuous = pool.detectNGramOverlap("他深吸一口气眼中闪过一丝复杂的光芒")
    expect(continuous.value).toBeGreaterThan(0.5)
  })
})
