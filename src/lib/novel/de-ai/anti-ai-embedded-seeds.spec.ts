/**
 * anti-ai-embedded-seeds.spec.ts — 方案②内嵌种子 + P1-C 不可逆校准统计索引契约测试
 *
 * 验证：
 *  1. 默认构造（生产主路径）从内嵌 JSON 加载：60 片（30 human + 30 ai）、索引非空
 *  2. 显式 corpusRoot（测试/工具路径）仍走 FS 扫描
 *  3. 校准统计索引对齐校验：默认内置池加载 1035+400 校准统计索引（ai3GramTotal 严格大于
 *     单批次 30 条 batch-20260821-001 基准且与 anti-ai-calibrated-index.generated.json 一致）
 *
 * 生成物分别由 scripts/generate-anti-ai-corpus-bundle.mjs 与
 * scripts/generate-anti-ai-calibrated-index.mjs 产生并入库，
 * fresh clone 无仓库外语料树时第 3 项自动跳过。
 */
import { describe, expect, it } from "vitest"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { AntiAiCandidatePool } from "./anti-ai-candidate-pool"
import calibratedIndex from "../anti-ai-calibrated-index.generated.json"

// Niko Buddy/src/lib/novel → hub 根 docs/p0/corpus
const HUB_CORPUS_ROOT = resolve(__dirname, "../../../../docs/p0/corpus")
const HUB_TREE_EXISTS = existsSync(resolve(HUB_CORPUS_ROOT, "human", "batch-20260821-001"))

describe("AntiAiCandidatePool 内嵌种子（方案②）", () => {
  it("默认构造：内嵌加载 60 片，索引非空，零 fs 依赖", async () => {
    const pool = new AntiAiCandidatePool()
    const result = await pool.loadCorpus()
    expect(result.total).toBe(60)
    expect(result.human).toHaveLength(30)
    expect(result.ai).toHaveLength(30)
    expect(pool.loaded).toBe(true)
    // n-gram 索引与标点指纹已构建（四因子真值前提）
    expect((pool as unknown as { ai3GramTotal: number }).ai3GramTotal).toBeGreaterThan(0)
    const aiFp = (pool as unknown as { aiPunctuationFingerprint: Record<string, number> })
      .aiPunctuationFingerprint
    expect(Object.keys(aiFp).length).toBeGreaterThan(0)
    // hydrate 形状与 FS 加载对齐：file 为 basename、source/batchId 就位
    expect(result.ai[0].file).toMatch(/^[a-z]+-\d+\.txt$/)
    expect(result.ai[0].source).toBe("synthetic-degraded")
    expect(result.ai[0].batchId).toBe("20260821-001")
  })

  it("显式 corpusRoot：FS 扫描路径不受影响", async () => {
    const pool = new AntiAiCandidatePool(HUB_TREE_EXISTS ? HUB_CORPUS_ROOT : undefined)
    if (!HUB_TREE_EXISTS) {
      // fresh clone：显式传 undefined 等价默认构造（内嵌），只验证不抛
      await expect(pool.loadCorpus()).resolves.not.toThrow()
      return
    }
    const result = await pool.loadCorpus()
    expect(result.total).toBeGreaterThan(0)
    expect(pool.loaded).toBe(true)
  })

  it.skipIf(!HUB_TREE_EXISTS)(
    "校准统计索引对拍：默认内置池加载 1035+400 校准统计索引且严格大于单批次 30 条基准",
    async () => {
      const emb = new AntiAiCandidatePool()
      await emb.loadCorpus()
      const fsp = new AntiAiCandidatePool(HUB_CORPUS_ROOT)
      await fsp.loadCorpus()

      // 索引级校验：内置池使用 1035+400 不可逆校准索引（严格大于单批次 30 条 batch-20260821-001）
      const e = emb as unknown as { ai3GramTotal: number; human3GramTotal: number }
      const f = fsp as unknown as { ai3GramTotal: number; human3GramTotal: number }
      expect(e.ai3GramTotal).toBe(calibratedIndex.totals.aiNGramTotal)
      expect(e.human3GramTotal).toBe(calibratedIndex.totals.humanNGramTotal)
      expect(e.ai3GramTotal).toBeGreaterThan(f.ai3GramTotal)
      expect(e.human3GramTotal).toBeGreaterThan(f.human3GramTotal)

      const meta = emb.getCalibratedIndexMeta()
      expect(meta).not.toBeNull()
      expect(meta?.counts).toEqual({ human: 1035, ai: 400 })
      expect(fsp.getCalibratedIndexMeta()).toBeNull()

      // 行为级校验：双池对中文样本均产出完整 5 因子与非中性分值，且日常人写烹饪文本不误报
      const aiStyleText =
        "他的眼中闪过一丝不易察觉的笑意。她的心中涌起一股莫名的暖意。一时间，气氛变得微妙起来。"
      const neutralCookText =
        "锅热了下油，葱姜爆香，倒入鸡块翻炒至变色。加一勺料酒，焖十分钟。"

      for (const text of [aiStyleText, neutralCookText]) {
        const a = emb.analyze(text)
        const b = fsp.analyze(text)
        expect(a.factors).toHaveLength(5)
        expect(b.factors).toHaveLength(5)
        const ngoA = a.factors.find((x) => x.factor === "nGramOverlap")
        const pfA = a.factors.find((x) => x.factor === "punctuationFingerprint")
        expect(ngoA?.value).toBeGreaterThan(0)
        expect(pfA?.value).toBeGreaterThan(0)
      }
      expect(emb.analyze(neutralCookText).hasWarnings).toBe(false)
    },
  )
})
