// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * anti-ai-calibrated-index.spec.ts — P1-C 不可逆反 AI 校准统计索引回归测试
 *
 * 验证：
 *  1. 无本地 docs/p0/corpus 目录的生产环境下，AntiAiCandidatePool 默认加载内嵌 60 条种子 +
 *     1035/400 不可逆校准统计索引（零 fs 调用），对真实中文样本产出非中性 nGramOverlap 与
 *     punctuationFingerprint 分值；
 *  2. 校准统计索引损坏或缺失时优雅回退至 60 条种子 buildIndexes()；
 *  3. 生成产物零原文、所有 n-gram 键长严格 <= 3、零孤例、零 unlicensed-ref、体积 < 150 KB；
 *  4. 离线生成器动态行为：仅聚合 indexed 批次、严格拒绝 blocked / unlicensed-ref 路径、
 *     支持 --check 漂移校验与 CI 无语料树独立校验；
 *  5. 与 anti-ai-seeds.generated.json（60 样本契约）及候选池公开接口完全兼容。
 */
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import calibratedIndex from "./anti-ai-calibrated-index.generated.json"
import seedsBundle from "./anti-ai-seeds.generated.json"
import {
  AntiAiCandidatePool,
  analysisReportToText,
  getEmbeddedCalibratedIndexMeta,
  quickAntiAiAnalysis,
} from "./anti-ai-candidate-pool"

const __dirname = dirname(fileURLToPath(import.meta.url))
const GENERATOR_SCRIPT = resolve(__dirname, "../../../scripts/generate-anti-ai-calibrated-index.mjs")
const COMMITTED_INDEX_PATH = resolve(__dirname, "./anti-ai-calibrated-index.generated.json")

const FORBIDDEN_RAW_FIELDS = new Set([
  "text",
  "content",
  "sample",
  "samples",
  "excerpt",
  "excerpts",
  "passage",
  "passages",
  "sentence",
  "sentences",
  "body",
])

function collectForbiddenKeys(node: unknown, prefix = "", out: string[] = []): string[] {
  if (node === null || typeof node !== "object") return out
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      collectForbiddenKeys(node[i], `${prefix}[${i}]`, out)
    }
    return out
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    const p = prefix ? `${prefix}.${k}` : k
    if (FORBIDDEN_RAW_FIELDS.has(k.toLowerCase())) out.push(p)
    if (v !== null && typeof v === "object") collectForbiddenKeys(v, p, out)
  }
  return out
}

afterEach(() => {
  vi.doUnmock("./anti-ai-corpus-fs")
  vi.doUnmock("./anti-ai-calibrated-index.generated.json")
  vi.resetModules()
})

describe("P1-C 脱离本地语料目录的生产回归（无 docs/p0/corpus）", () => {
  it("无本地语料树且零 FS 调用下，默认池产出非中性 nGramOverlap 与 punctuationFingerprint 分值", async () => {
    vi.resetModules()
    const resolveRootSpy = vi.fn(() => null)
    const loadLayerSpy = vi.fn(() => [])
    vi.doMock("./anti-ai-corpus-fs", () => ({
      resolveDefaultCorpusRoot: resolveRootSpy,
      loadCorpusLayer: loadLayerSpy,
    }))

    const mod = await import("./anti-ai-candidate-pool")
    const pool = new mod.AntiAiCandidatePool()
    const loaded = await pool.loadCorpus()

    // 保留 60 样本种子列表与兼容口径，且零文件系统调用
    expect(loaded.total).toBe(60)
    expect(loaded.human).toHaveLength(30)
    expect(loaded.ai).toHaveLength(30)
    expect(loaded.source).toBe("synthetic-degraded")
    expect(pool.loaded).toBe(true)
    expect(resolveRootSpy).not.toHaveBeenCalled()
    expect(loadLayerSpy).not.toHaveBeenCalled()

    // 已装载 1035+400 不可逆校准统计索引元数据
    const meta = pool.getCalibratedIndexMeta()
    expect(meta).not.toBeNull()
    expect(meta?.irreversible).toBe(true)
    expect(meta?.counts).toEqual({ human: 1035, ai: 400 })
    expect(meta?.totals.aiNGramTotal).toBe(calibratedIndex.totals.aiNGramTotal)
    expect(meta?.totals.humanNGramTotal).toBe(calibratedIndex.totals.humanNGramTotal)

    // 对真实中文 AI 腔样本与人写样本均产出非中性双因子分值
    const aiSample =
      "清晨，阳光透过窗帘照进房间，显得十分温暖。她深吸一口气，眼中闪过一丝复杂的情绪，心中五味杂陈。一时间，空气仿佛凝固了一般，气氛变得微妙起来。"
    const humanSample =
      "雨停在傍晚七点，地铁口还在滴水。林晚把折伞甩了两下，没甩干，索性夹在腋下。巷口老张掀开蒸笼，白气裹着葱油香味扑了一脸。"

    const aiReport = pool.analyze(aiSample)
    const humanReport = pool.analyze(humanSample)

    expect(aiReport.factors).toHaveLength(5)
    expect(humanReport.factors).toHaveLength(5)

    const aiNgo = aiReport.factors.find((f) => f.factor === "nGramOverlap")
    const aiPf = aiReport.factors.find((f) => f.factor === "punctuationFingerprint")
    const humanNgo = humanReport.factors.find((f) => f.factor === "nGramOverlap")
    const humanPf = humanReport.factors.find((f) => f.factor === "punctuationFingerprint")

    expect(aiNgo).toBeDefined()
    expect(aiPf).toBeDefined()
    expect(humanNgo).toBeDefined()
    expect(humanPf).toBeDefined()

    // 非中性核心断言：脱离本地语料树后 nGramOverlap 与 punctuationFingerprint 均产出真值
    expect(aiNgo!.value).toBeGreaterThan(0)
    expect(aiNgo!.value).toBeLessThanOrEqual(1)
    expect(aiPf!.value).toBeGreaterThan(0)
    expect(aiPf!.value).toBeLessThanOrEqual(1)
    expect(humanNgo!.value).toBeGreaterThan(0)
    expect(humanPf!.value).toBeGreaterThan(0)
    // AI 模板化文本的 AI n-gram 重合度高于口语化人写叙事
    expect(aiNgo!.value).toBeGreaterThan(humanNgo!.value)
    // 人写对照不应误报
    expect(humanReport.hasWarnings).toBe(false)
  })

  it("校准统计索引非法时优雅回退至 60 条种子 buildIndexes()，不抛错且保持五因子可用", async () => {
    vi.resetModules()
    vi.doMock("./anti-ai-calibrated-index.generated.json", () => ({
      default: { schemaVersion: 999, broken: true },
    }))
    vi.doMock("./anti-ai-corpus-fs", () => ({
      resolveDefaultCorpusRoot: () => null,
      loadCorpusLayer: () => [],
    }))

    const mod = await import("./anti-ai-candidate-pool")
    expect(mod.getEmbeddedCalibratedIndexMeta()).toBeNull()

    const pool = new mod.AntiAiCandidatePool()
    const loaded = await pool.loadCorpus()
    expect(loaded.total).toBe(60)
    expect(pool.loaded).toBe(true)
    expect(pool.getCalibratedIndexMeta()).toBeNull()

    const report = pool.analyze("雨停在傍晚七点，地铁口还在滴水。林晚把折伞甩了两下，没甩干，索性夹在腋下。")
    expect(report.factors).toHaveLength(5)
    expect(report.factors.find((f) => f.factor === "punctuationFingerprint")!.value).toBeGreaterThan(0)
  })
})

describe("P1-C 生成产物零原文、不可逆与零 unlicensed-ref 静态契约", () => {
  const rawJson = readFileSync(COMMITTED_INDEX_PATH, "utf8")

  it("产物紧凑（< 150 KB）、含 SHA-256 摘要、仅聚合 1035 human + 400 ai 授权批次", () => {
    const byteSize = Buffer.byteLength(rawJson, "utf8")
    expect(byteSize).toBeGreaterThan(1024)
    expect(byteSize).toBeLessThan(150 * 1024)

    expect(calibratedIndex.schemaVersion).toBe(1)
    expect(calibratedIndex.kind).toBe("anti-ai-calibrated-statistical-index")
    expect(calibratedIndex.irreversible).toBe(true)
    expect(calibratedIndex.corpusDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(calibratedIndex.counts).toEqual({ human: 1035, ai: 400 })
    expect(calibratedIndex.indexedBatches.length).toBeGreaterThanOrEqual(6)
    expect(calibratedIndex.totals.ai2GramTotal + calibratedIndex.totals.ai3GramTotal).toBe(
      calibratedIndex.totals.aiNGramTotal,
    )
    expect(calibratedIndex.totals.human2GramTotal + calibratedIndex.totals.human3GramTotal).toBe(
      calibratedIndex.totals.humanNGramTotal,
    )
  })

  it("零原文与零 unlicensed-ref：递归无违禁字段、所有 n-gram 键严格为 2~3 字中文且无孤例", () => {
    expect(rawJson.toLowerCase()).not.toContain("unlicensed")
    expect(collectForbiddenKeys(calibratedIndex)).toEqual([])

    const cjk2Re = /^[\u4e00-\u9fff]{2}$/
    const cjk3Re = /^[\u4e00-\u9fff]{3}$/
    const tables: Array<[Record<string, number>, RegExp, number]> = [
      [calibratedIndex.ngrams.ai2, cjk2Re, 2],
      [calibratedIndex.ngrams.ai3, cjk3Re, 3],
      [calibratedIndex.ngrams.human2, cjk2Re, 2],
      [calibratedIndex.ngrams.human3, cjk3Re, 3],
    ]
    for (const [table, re, expectedLen] of tables) {
      const entries = Object.entries(table)
      expect(entries.length).toBeGreaterThan(0)
      for (const [k, count] of entries) {
        expect(k.length).toBe(expectedLen)
        expect(k.length).toBeLessThanOrEqual(3)
        expect(re.test(k)).toBe(true)
        expect(Number.isInteger(count) && count >= 2).toBe(true)
      }
    }

    for (const layer of ["ai", "human"] as const) {
      for (const ch of Object.keys(calibratedIndex.punctuation[layer].counts)) {
        expect(ch.length).toBe(1)
      }
    }
  })

  it("导出只读元数据与 60 样本种子及候选池公开接口完全兼容", async () => {
    const meta = getEmbeddedCalibratedIndexMeta()
    expect(meta).not.toBeNull()
    expect(Object.isFrozen(meta)).toBe(true)
    expect(Object.isFrozen(meta?.indexedBatches)).toBe(true)

    // 60 样本种子契约 100% 保持
    expect(seedsBundle.samples).toHaveLength(60)
    expect(seedsBundle.batchIds).toEqual(["20260821-001"])

    // 便捷接口与格式化输出兼容
    const report = quickAntiAiAnalysis("他推开门，院子里静悄悄的，只有风吹过竹叶的声音。")
    expect(report.factors).toHaveLength(5)
    expect(analysisReportToText(report)).toContain("nGramOverlap")

    const pool = new AntiAiCandidatePool()
    await pool.loadCorpus()
    expect(pool.getCalibratedIndexMeta()?.corpusDigest).toBe(calibratedIndex.corpusDigest)
  })
})

describe("P1-C 生成器动态隔离与 --check 契约", () => {
  it("拒绝 blocked / unlicensed-ref 批次（金丝雀零泄漏），支持 --check 与 CI 无语料树校验", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "calibrated-index-spec-"))
    try {
      const corpusRoot = join(tmpRoot, "corpus")
      const outPath = join(tmpRoot, "calibrated.generated.json")

      // 搭 fixture：1 个合法 indexed 批 + 1 个 blocked unlicensed-ref 金丝雀批
      const humanIndexedDir = join(corpusRoot, "human", "batch-20260821-001")
      const aiIndexedDir = join(corpusRoot, "ai", "batch-20260821-001")
      const blockedDir = join(corpusRoot, "human", "batch-20260823-unlicensed-ref")
      mkdirSync(humanIndexedDir, { recursive: true })
      mkdirSync(aiIndexedDir, { recursive: true })
      mkdirSync(blockedDir, { recursive: true })

      writeFileSync(
        join(humanIndexedDir, "dushi-001.txt"),
        "雨停在傍晚七点，巷口石板路泛着水光。".repeat(8),
        "utf8",
      )
      writeFileSync(
        join(aiIndexedDir, "dushi-001.txt"),
        "清晨阳光透过窗帘照进房间，气氛显得十分微妙。".repeat(8),
        "utf8",
      )
      // 金丝雀独有汉字组合：若 blocked 批被误读则会落入索引
      writeFileSync(
        join(blockedDir, "yanqing-001.txt"),
        "饕餮貔貅麒麟凤凰獬豸。".repeat(12),
        "utf8",
      )

      writeFileSync(
        join(corpusRoot, "manifest.json"),
        JSON.stringify(
          {
            batches: [
              { id: "batch-20260821-001", status: "indexed", license_channel: "self-authored" },
              { id: "batch-20260823-unlicensed-ref", status: "blocked", license_channel: "unlicensed-disputed" },
            ],
          },
          null,
          2,
        ),
        "utf8",
      )

      // 1. 生成并验证零泄漏
      execFileSync(process.execPath, [GENERATOR_SCRIPT], {
        stdio: "pipe",
        env: {
          ...process.env,
          ANTI_AI_CORPUS_ROOT: corpusRoot,
          ANTI_AI_CALIBRATED_INDEX_OUTPUT: outPath,
        },
      })
      const generatedRaw = readFileSync(outPath, "utf8")
      const generated = JSON.parse(generatedRaw) as typeof calibratedIndex
      expect(generated.indexedBatches).toEqual(["batch-20260821-001"])
      expect(generated.counts).toEqual({ human: 1, ai: 1 })
      expect(generatedRaw).not.toContain("unlicensed")
      expect(generatedRaw).not.toContain("饕餮")
      expect(generatedRaw).not.toContain("獬豸")

      // 2. --check 强一致校验通过
      execFileSync(process.execPath, [GENERATOR_SCRIPT, "--check"], {
        stdio: "pipe",
        env: {
          ...process.env,
          ANTI_AI_CORPUS_ROOT: corpusRoot,
          ANTI_AI_CALIBRATED_INDEX_OUTPUT: outPath,
        },
      })

      // 3. CI 无语料目录时 --check 安全跳过漂移并完成静态合规校验
      execFileSync(process.execPath, [GENERATOR_SCRIPT, "--check"], {
        stdio: "pipe",
        env: {
          ...process.env,
          ANTI_AI_CORPUS_ROOT: join(tmpRoot, "nonexistent-corpus-dir"),
          ANTI_AI_CALIBRATED_INDEX_OUTPUT: outPath,
        },
      })

      // 4. 若产物被篡改写入违禁原文 text 字段，--check 必须非 0 拒绝
      const tampered = { ...generated, text: "leaked raw sentence" }
      writeFileSync(outPath, JSON.stringify(tampered), "utf8")
      expect(() =>
        execFileSync(process.execPath, [GENERATOR_SCRIPT, "--check"], {
          stdio: "pipe",
          env: {
            ...process.env,
            ANTI_AI_CORPUS_ROOT: join(tmpRoot, "nonexistent-corpus-dir"),
            ANTI_AI_CALIBRATED_INDEX_OUTPUT: outPath,
          },
        }),
      ).toThrow()
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
