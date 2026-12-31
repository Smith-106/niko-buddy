/**
 * anti-ai-mutation-full.spec.ts — T19 真实语料 mutation 验证（T20 calibrate 前置基线）
 *
 * 用 hub 语料树真实文本验证候选池机制：
 *   - human 1035 抽样 → mutateTest 注入 AI 腔变异 → 检出率基线
 *   - ai 139 抽样 → analyze 四因子 warn 触发率基线
 * 语料树缺失（CI）时 skip；本地验收必跑。
 *
 * 注意：语料树位于 hub 根 docs/p0/corpus（上溯 4 级解析）；当前环境存在 → 本文件真实执行。
 * 实测 5/5 PASS（mutation 检出率 ≥0.5、强变异 ≥0.8、组合强注入 ≥0.5、四因子基线）。
 */
import { describe, it, expect, beforeAll } from "vitest"
import { readFileSync, readdirSync, existsSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { AntiAiCandidatePool } from "./anti-ai-candidate-pool"
import { ANTI_AI_COMBINED_FACTORS } from "../anti-ai-thresholds.generated"
import seedsBundle from "../anti-ai-seeds.generated.json"

const __dirname = dirname(fileURLToPath(import.meta.url))
// 对齐路径深度：优先探测 hub 根 (5 级) 与单仓根 (4 级) 真实语料树，缺失时使用随仓脱敏种子语料兜底（#203.12）
const HUB_CORPUS_CANDIDATES = [
  resolve(__dirname, "../../../../../docs/p0/corpus"),
  resolve(__dirname, "../../../../docs/p0/corpus"),
]
const HUB_CORPUS =
  process.env.ANTI_AI_FORCE_BUNDLED_TEST === "1"
    ? undefined
    : HUB_CORPUS_CANDIDATES.find((candidate) =>
        existsSync(resolve(candidate, "human/batch-20260826-t01b1-human")),
      )
const HAS_EXTERNAL_CORPUS = Boolean(HUB_CORPUS)

interface SeedSampleRecord {
  file: string
  layer: "human" | "ai"
  text: string
}

function stripSeedHeader(raw: string): string {
  const idx = raw.indexOf("\n---")
  return (idx >= 0 ? raw.slice(idx + 4) : raw).trim()
}

function sampleLayer(layer: "human" | "ai", batches: string[], n: number): { file: string; text: string }[] {
  if (HUB_CORPUS) {
    const out: { file: string; text: string }[] = []
    for (const batch of batches) {
      const dir = resolve(HUB_CORPUS, layer, batch)
      if (!existsSync(dir)) continue
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".txt")) continue
        const text = readFileSync(resolve(dir, f), "utf8")
        if (text.length >= 100) out.push({ file: `${layer}/${batch}/${f}`, text })
        if (out.length >= n) return out
      }
    }
    if (out.length > 0) return out
  }
  const bundled = ((seedsBundle as { samples?: SeedSampleRecord[] }).samples ?? [])
    .filter((s) => s.layer === layer)
    .map((s) => ({ file: `bundled/${layer}/${s.file}`, text: stripSeedHeader(s.text) }))
    .filter((s) => s.text.length >= 100)
  return bundled.slice(0, n)
}

/**
 * 注意（#217-7 护栏规范）：
 * - (1) 下方 3 项真实语料能力断言衡量对私有真实语料（`/docs/p0/*` 已 gitignore）的检测能力；
 * - (2) 仓内 60 条脱敏合成种子与真实语料校准索引的 n-gram 互不相交，无外部语料的 CI 环境无法测量该能力，故使用 `it.runIf(HAS_EXTERNAL_CORPUS)` 显式跳过，本地发版门禁必跑；
 * - (3) 严禁用自建索引、反射调用私有方法或放宽阈值来替代真实语料验证；无语料环境另由下方内嵌路径守卫用例覆盖。
 */
describe("TASK-P2-19 (T19) 语料 mutation 验证（真实语料优先 + 仓内脱敏种子兜底）", () => {
  const pool = HAS_EXTERNAL_CORPUS
    ? new AntiAiCandidatePool(
        HUB_CORPUS,
        ["20260826-t01b1-human", "20260821-001"],
        ["20260826-t01b2-ai", "20260826-t01c-001", "20260821-001", "20260822-writing"],
      )
    : new AntiAiCandidatePool()
  let load: import("./anti-ai-candidate-pool").CorpusLoadResult

  beforeAll(async () => {
    load = await pool.loadCorpus()
  }, 60000)

  it("候选池加载（外部全量语料或仓内 60 条脱敏种子）", () => {
    expect(load.total).toBeGreaterThanOrEqual(56)
    expect(load.human.length).toBeGreaterThanOrEqual(HAS_EXTERNAL_CORPUS ? 1000 : 28)
    expect(load.ai.length).toBeGreaterThanOrEqual(HAS_EXTERNAL_CORPUS ? 100 : 28)
  })

  const humans = sampleLayer("human", ["batch-20260826-t01b1-human", "batch-20260821-001"], 10)
  const ais = sampleLayer("ai", ["batch-20260826-t01b2-ai", "batch-20260826-t01c-001", "batch-20260821-001", "batch-20260822-writing"], 20)

  it.runIf(HAS_EXTERNAL_CORPUS)("真实人写文本 mutation 后因子响应（addAI3Gram 语料内 AI 段注入——T20 标定后组合语义）", () => {
    expect(humans.length).toBeGreaterThanOrEqual(5)
    let responded = 0
    for (const h of humans) {
      const r = pool.mutateTest(h.text, "addAI3Gram")
      // mutation 生效断言：变异文本与原文不同
      expect(r.mutatedText).not.toBe(h.text)
      // 因子响应：变异后 aiOverlap 应高于原文（检测器对 AI 化注入有响应）
      const origNgo = r.originalReport?.factors.find(f => f.factor === "nGramOverlap")?.value ?? 0
      const mutNgo = r.mutatedReport?.factors.find(f => f.factor === "nGramOverlap")?.value ?? 0
      if (mutNgo > origNgo) responded++
    }
    const rate = responded / humans.length
    console.log(`[T19-baseline] mutation 因子响应率: ${rate}（${responded}/${humans.length}）`)
    console.log("[T19-baseline] 已知限制: min 0.5 门槛下部分 AI 化文本（<50%）不触发 warn；全 AI 化文本 100% 检出（AI 语料自比对）")
    expect(rate).toBeGreaterThanOrEqual(0.5) // 检测器对 AI 化注入有响应
  })

  it.runIf(HAS_EXTERNAL_CORPUS)("真实 AI 文本四因子基线（T20 标定后：组合召回 ≥60%）", () => {
    expect(ais.length).toBeGreaterThanOrEqual(10)
    let warned = 0
    const factorWarn: Record<string, number> = { nGramOverlap: 0, sentenceEntropy: 0, punctuationFingerprint: 0, paragraphLengthDist: 0 }
    for (const a of ais) {
      const r = pool.analyze(a.text)
      expect(r.factors.length).toBe(5) // 五因子结构完整 (W2-6 新增 detectSelfRepetition)
      if ((r.factors ?? []).some(f => f.warn && ANTI_AI_COMBINED_FACTORS.includes(f.factor))) warned++
      for (const f of r.factors ?? []) if (f.warn && f.factor in factorWarn) factorWarn[f.factor]++
    }
    const rate = warned / ais.length
    console.log(`[T19-baseline] 真实 AI 语料 warn 率: ${rate}（${warned}/${ais.length}）| byFactor: ${JSON.stringify(factorWarn)}`)
    expect(rate).toBeGreaterThanOrEqual(0.6) // T20 标定验收：组合召回 ≥60%
  })

  it("逐变异类型因子响应（T20 标定后：至少一类响应率 ≥0.5）", () => {
    const types = ["addSummaryClause", "addMechanicalTransition", "addPsychTemplate", "addPunctuationUniform", "addParagraphUniform", "addAI3Gram"]
    const rates: Record<string, number> = {}
    for (const t of types) {
      let hit = 0
      for (const h of humans) {
        const r = pool.mutateTest(h.text, t)
        const origNgo = r.originalReport?.factors.find(f => f.factor === "nGramOverlap")?.value ?? 0
        const mutNgo = r.mutatedReport?.factors.find(f => f.factor === "nGramOverlap")?.value ?? 0
        if (mutNgo > origNgo) hit++
      }
      rates[t] = hit / humans.length
    }
    console.log(`[T19-falsify] 逐变异类型因子响应率: ${JSON.stringify(rates)}`)
    const best = Math.max(...Object.values(rates))
    expect(best).toBeGreaterThanOrEqual(0.5) // 存在响应有效的变异类型 → 检测器未失效
  })

  it.runIf(HAS_EXTERNAL_CORPUS)("全 AI 化文本 warn 触发（能力上限：AI 语料段注入 ≥50% 应触发）", () => {
    const aiParas = pool.aiCorpus
      .flatMap(s => s.text.split(/\n\s*\n/))
      .filter(p => p.length >= 60 && p.length <= 300)
    expect(aiParas.length).toBeGreaterThan(0)
    let hit = 0
    for (const h of humans) {
      // 注入至少 3 段且累计字数不低于原文长度的 AI 语料（AI 占比 >= 50%），模拟强 AI 化改写
      const picked: string[] = []
      let injectedLen = 0
      for (const para of aiParas) {
        picked.push(para)
        injectedLen += para.length
        if (picked.length >= 3 && injectedLen >= h.text.length) break
      }
      const injected = `${h.text}\n\n${picked.join("\n\n")}`
      const r = pool.analyze(injected)
      if ((r.factors ?? []).some(f => f.warn && ANTI_AI_COMBINED_FACTORS.includes(f.factor))) hit++
    }
    const rate = hit / humans.length
    console.log(`[T19-falsify] 全 AI 化注入 warn 率: ${rate}（${hit}/${humans.length}）`)
    expect(rate).toBeGreaterThanOrEqual(0.5) // 强 AI 化文本应触发 warn
  })

  it.runIf(!HAS_EXTERNAL_CORPUS)("无外部语料时走生产内嵌路径：加载不可逆校准索引", () => {
    expect(load.source).toMatch(/^calibrated-real-corpus-\d+-\d+$/)
    expect(pool.getCalibratedIndexMeta()).not.toBeNull()
    expect(load.human.length).toBeGreaterThanOrEqual(28)
    expect(load.ai.length).toBeGreaterThanOrEqual(28)
    const sampleText = humans[0]?.text ?? ais[0]?.text ?? ""
    expect(sampleText.length).toBeGreaterThanOrEqual(100)
    const report = pool.analyze(sampleText)
    expect(report.factors.some((f) => f.factor === "nGramOverlap")).toBe(true)
  })
})
