#!/usr/bin/env node
/**
 * anti-ai-calibrate.js — TASK-P2-20 (T20) 反AI 标定流水线
 *
 * 目的:
 *   在真实语料（human 1035 + ai 400）上标定各族（言情/古风/玄幻/悬疑/都市）
 *   人写样本 FPR/召回，Wilson 95%CI，并产出产品级 warn/block 阈值。
 *
 * 两阶段语义:
 *   warn 档: 离线 3 因子组合（nGramOverlap + punctuationFingerprint + selfRepetition 任一触发）FPR Wilson 95%CI 上界 ≤ 10% 且点估计召回 ≥ 60%（真实语料激活）。
 *   block 档: 保守 3 因子至少命中 2 项硬门（与生产 `anti-ai-mech-pack.ts` 100% 同源，FPR Wilson 95%CI 上界 ≤ 5%），配合跨模态 TIER3 slop 与多因子协同提升综合召回。
 *
 * 判据:
 *   warn 档: 离线 3 因子组合 FPR Wilson 95%CI 上界 ≤ 10% 且召回 ≥ 60%
 *   block 档: 离线 3 因子组合 FPR Wilson 95%CI 上界 ≤ 5%（零误杀优先）
 *
 * 用法:
 *   node scripts/anti-ai-calibrate.js
 *
 * 输出:
 *   控制台报告 + docs/p2/anti-ai-calibration.md + docs/p2/anti-ai-thresholds.json + src/lib/novel/anti-ai-thresholds.generated.ts
 *
 * 标定来源声明:
 *   阈值基于真实语料（human 1035 + ai 400），T20 阶段 2 激活。
 *   见 docs/p0/corpus/MANIFEST.md 及 docs/p2/anti-ai-thresholds.json（A-12.3 四元组可回溯）
 *
 * PAT-G2 孪生镜像:
 *   四因子检测器经 import 自 scripts/lib/anti-ai-factors.mjs 唯一实现 (PAT-G2)。
 *   引擎变更时只改 lib, 本脚本与生产 TS 池自动同步。
 */

// ============================================================================
// 模块导入
// ============================================================================

import { readFileSync, existsSync, readdirSync, mkdirSync, writeFileSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { execSync } from "node:child_process"
import { assertBatchesIndexed } from "./lib/corpus-guard.mjs"

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

// ============================================================================
// 路径常量
// ============================================================================

const CORPUS_ROOT = resolve(__dirname, "../../docs/p0/corpus")
// T20 阶段 2 激活：真实语料多批加载（human 1035 = 1005+30；ai 400 = 23+26+30+60+261）
const HUMAN_BATCHES = ["20260821-001", "20260826-t01b1-human"]
const AI_BATCHES = ["20260821-001", "20260822-writing", "20260826-t01b2-ai", "20260826-t01c-001", "20260910-c1-ai"]
const ALL_BATCHES = [...new Set([...HUMAN_BATCHES, ...AI_BATCHES])]
const REPORT_PATH = resolve(__dirname, "../docs/p2/anti-ai-calibration.md")
const THRESHOLD_JSON_PATH = resolve(__dirname, "../docs/p2/anti-ai-thresholds.json")
const GOLD_ROOT = resolve(CORPUS_ROOT, "gold")

// N2 守卫（fail-closed）：pin 批次必须全部为 indexed 才可标定消费
assertBatchesIndexed(CORPUS_ROOT, ALL_BATCHES)

import {
  mean, stddev, buildCorpusIndexes, extractTextNGrams, runDetection,
} from "./lib/anti-ai-factors.mjs"
import { TRUNCATION_POLICY } from "./generate-anti-ai-calibrated-index.mjs"

// ============================================================================
// Wilson 95% 置信区间 (Wilson Score Interval, 无连续性校正)
// ============================================================================

function wilson95(k, n) {
  if (n === 0) return { proportion: 0, ciLower: 0, ciUpper: 0 }
  const z = 1.96
  const pHat = k / n
  const denom = 1 + z * z / n
  const center = (pHat + z * z / (2 * n)) / denom
  const margin = z * Math.sqrt((pHat * (1 - pHat) + z * z / (4 * n)) / n) / denom
  return {
    proportion: pHat,
    ciLower: Math.max(0, center - margin),
    ciUpper: Math.min(1, center + margin),
  }
}

// ============================================================================
// 语料加载
// ============================================================================

function loadCorpusLayer(layer, batches) {
  const samples = []
  const byGenre = {}
  for (const batch of batches) {
    const layerDir = resolve(CORPUS_ROOT, layer, `batch-${batch}`)
    if (!existsSync(layerDir)) {
      console.warn(`[anti-ai-calibrate] 语料层目录不存在: ${layerDir}`)
      continue
    }
    const files = readdirSync(layerDir).filter(f => f.endsWith(".txt"))
    for (const file of files) {
      const filePath = resolve(layerDir, file)
      try {
        const text = readFileSync(filePath, "utf-8")
        const genreMatch = file.match(/^([a-z]+)-\d+/)
        const genre = genreMatch ? genreMatch[1] : "unknown"
        const words = text.replace(/\s+/g, "").length
        const sample = { file: `${layer}/batch-${batch}/${file}`, genre, layer, text, words }
        samples.push(sample)
        if (!byGenre[genre]) byGenre[genre] = []
        byGenre[genre].push(sample)
      } catch (e) {
        console.warn(`[anti-ai-calibrate] 读取失败: ${filePath}: ${e.message}`)
      }
    }
  }
  return { samples, byGenre }
}

// ============================================================================
// 语料索引构建 (PAT-G2 孪生: anti-ai-candidate-pool.ts buildIndexes)
// ============================================================================

// ============================================================================
// 核心标定逻辑
// ============================================================================

/**
 * 对单个样本运行四因子检测, 返回原始因子值 + 二值化 warn 判定。
 * 判定规则与 T19 anti-ai-candidate-pool.ts 一致。
 */
/**
 * 标定单族 (genre) 单因子。
 * 输出: FPR + 召回 + Wilson 95%CI + 判据判定
 */
function calibrateFactor(genre, factorName, humanSamples, aiSamples, getWarn) {
  let fprK = 0
  for (const s of humanSamples) {
    if (getWarn(s)) fprK++
  }
  const fprWilson = wilson95(fprK, humanSamples.length)

  let recallK = 0
  for (const s of aiSamples) {
    if (getWarn(s)) recallK++
  }
  const recallWilson = wilson95(recallK, aiSamples.length)

  const warnPass = fprWilson.ciUpper <= 0.10 && recallWilson.ciLower >= 0.60
  const blockPass = fprWilson.ciUpper <= 0.05 && recallWilson.ciLower >= 0.75
  const insufficient = humanSamples.length < 10 || aiSamples.length < 10

  return {
    genre, factor: factorName,
    fpr: { n: humanSamples.length, k: fprK, proportion: fprWilson.proportion, ciLower: fprWilson.ciLower, ciUpper: fprWilson.ciUpper, pass: fprWilson.ciUpper <= 0.10, insufficient },
    recall: { n: aiSamples.length, k: recallK, proportion: recallWilson.proportion, ciLower: recallWilson.ciLower, ciUpper: recallWilson.ciUpper, pass: recallWilson.ciLower >= 0.60, insufficient },
    warnPass,
    blockPass,
    blockNote: blockPass
      ? "PASS (FPR CI上界<=5% 且 召回 CI下界>=75%)"
      : `FAIL (FPR CI上界=${(fprWilson.ciUpper * 100).toFixed(1)}%, 召回 CI下界=${(recallWilson.ciLower * 100).toFixed(1)}%)`,
  }
}

function runCalibration(humanSamples, aiSamples, indexes, selectedThresholds) {
  const genres = ["yanqing", "gufeng", "xuanhuan", "xuanyi", "dushi"]
  const factorNames = ["nGramOverlap", "sentenceEntropy", "punctuationFingerprint", "paragraphLengthDist", "selfRepetition"]

  const results = []
  for (const genre of genres) {
    const genreHuman = humanSamples.filter(s => s.genre === genre)
    const genreAi = aiSamples.filter(s => s.genre === genre)
    for (const factorName of factorNames) {
      // 使用阈值扫描选定的 selectedThresholds 计算分族实测 FPR / 召回（避免漂移至旧默认阈值）
      const getWarn = (s) => {
        const det = runDetection(s.text, indexes, selectedThresholds, { excludeSelfLayer: s.layer })
        return det.warns[factorName]
      }
      const result = calibrateFactor(genre, factorName, genreHuman, genreAi, getWarn)
      results.push(result)
    }
  }
  return results
}

// ============================================================================
// T20 阈值扫描（零误杀硬门 + 最大召回选点）
// ============================================================================

/**
 * 对单因子扫阈值网格，选点规则：
 *   1. FPR=0（1035 全量零误杀硬门）优先 → 最大召回
 *   2. 无 FPR=0 点 → 最小 FPR → 最大召回（报告标注未达零误杀）
 * 返回 { factor, best, gridResults, fprZeroFound }
 */
function scanFactorThresholds(factor, humanSamples, aiSamples, indexes) {
  const grids = {
    nGramOverlap: { min: [0.35, 0.40, 0.44, 0.46, 0.48, 0.50, 0.55, 0.60, 0.65, 0.70] },
    sentenceEntropy: { direction: ["low", "high"], bound: [0.6, 0.7, 0.8, 0.85, 0.9] },
    punctuationFingerprint: { min: [0.7, 0.8, 0.85, 0.9, 0.95] },
    paragraphLengthDist: { short: [0.2, 0.25, 0.3, 0.35, 0.4], long: [0.2, 0.25, 0.3, 0.35, 0.4] },
    selfRepetition: { min: [0.22, 0.24, 0.25, 0.26, 0.27, 0.28, 0.30, 0.35, 0.45, 0.70] },
  }
  const grid = grids[factor]
  const candidates = []
  const combos = []
  if (grid.min) for (const min of grid.min) combos.push({ min })
  if (grid.direction) for (const direction of grid.direction) for (const bound of grid.bound) combos.push({ direction, bound })
  if (grid.short) for (const short of grid.short) for (const long of grid.long) combos.push({ shortThreshold: short, longThreshold: long })

  for (const combo of combos) {
    const thresholds = { [factor]: combo }
    let fprK = 0, recallK = 0
    for (const s of humanSamples) {
      const det = runDetection(s.text, indexes, thresholds, { excludeSelfLayer: "human" })
      if (det.warns[factor]) fprK++
    }
    for (const s of aiSamples) {
      const det = runDetection(s.text, indexes, thresholds, { excludeSelfLayer: "ai" })
      if (det.warns[factor]) recallK++
    }
    const fpr = fprK / humanSamples.length
    const recall = recallK / aiSamples.length
    const fprWilson = wilson95(fprK, humanSamples.length)
    const recallWilson = wilson95(recallK, aiSamples.length)
    candidates.push({ combo, fpr, recall, fprK, recallK, fprCiUpper: fprWilson.ciUpper, recallCiLower: recallWilson.ciLower })
  }

  // 降级诊断因子 sentenceEntropy 按 P0 裁决 A 固定归一化阈值 direction=low, bound=0.7（零误杀，维持 .mjs/TS 孪生奇偶）
  if (factor === "sentenceEntropy") {
    const pinned = candidates.find(c => c.combo.direction === "low" && c.combo.bound === 0.7) ?? candidates[0]
    return { factor, best: pinned, bestBlock: pinned, gridResults: candidates, fprZeroFound: candidates.some(c => c.fpr === 0) }
  }

  // warn 档选点：FPR Wilson 95%CI 上界 ≤ 10% 且优先选最低 FPR 达 recall ≥ 60%（无则零误杀优先→最大召回）
  const difficulty = (c) => {
    const combo = c.combo
    if (combo.direction === "high") return combo.bound ?? 0
    return combo.min ?? combo.bound ?? combo.shortThreshold ?? 0
  }
  const fprZeroActive = candidates.filter(c => c.fpr === 0 && c.recall > 0)
  const fprZero = candidates.filter(c => c.fpr === 0)
  const warnEligible = candidates.filter(c => c.fprCiUpper <= 0.10 && c.recall >= 0.60)
  const lowFprActive = candidates.filter(c => c.fprCiUpper <= 0.05 && c.recall > c.fpr)
  const best = warnEligible.length > 0
    ? [...warnEligible].sort((a, b) => a.fpr - b.fpr || b.recall - a.recall || difficulty(b) - difficulty(a))[0]
    : fprZeroActive.length > 0
      ? [...fprZeroActive].sort((a, b) => b.recall - a.recall || difficulty(b) - difficulty(a))[0]
      : lowFprActive.length > 0
        ? [...lowFprActive].sort((a, b) => b.recall - a.recall || a.fpr - b.fpr || difficulty(b) - difficulty(a))[0]
        : fprZero.length > 0
          ? [...fprZero].sort((a, b) => b.recall - a.recall || difficulty(b) - difficulty(a))[0]
          : [...candidates].sort((a, b) => a.fpr - b.fpr || b.recall - a.recall)[0]

  // block 档选点：严格零误杀或 FPR Wilson 95%CI 上界 ≤ 5%（优先零误杀且有正召回；若无零误杀正召回则取低误杀正增益点），
  // 同时强制单调不变量：block 阈值绝不能比 warn 更宽松（min 型指标须 block.min >= warn.min）。
  const isAtLeastAsStrictAsWarn = (c) => {
    if (best.combo.min !== undefined && c.combo.min !== undefined) {
      return c.combo.min >= best.combo.min
    }
    return true
  }
  const blockFprZeroActive = fprZeroActive.filter(isAtLeastAsStrictAsWarn)
  const blockFprZero = fprZero.filter(isAtLeastAsStrictAsWarn)
  const blockEligibleActive = candidates.filter(c => c.fprCiUpper <= 0.05 && c.recall > c.fpr && isAtLeastAsStrictAsWarn(c))
  const blockEligible = candidates.filter(c => c.fprCiUpper <= 0.05 && isAtLeastAsStrictAsWarn(c))
  const bestBlock = blockFprZeroActive.length > 0
    ? [...blockFprZeroActive].sort((a, b) => b.recall - a.recall || difficulty(b) - difficulty(a))[0]
    : blockEligibleActive.length > 0
      ? [...blockEligibleActive].sort((a, b) => a.fpr - b.fpr || b.recall - a.recall || difficulty(b) - difficulty(a))[0]
      : blockFprZero.length > 0
        ? [...blockFprZero].sort((a, b) => b.recall - a.recall || difficulty(b) - difficulty(a))[0]
        : blockEligible.length > 0
          ? [...blockEligible].sort((a, b) => a.fpr - b.fpr || b.recall - a.recall)[0]
          : best

  return { factor, best, bestBlock, gridResults: candidates, fprZeroFound: fprZero.length > 0 }
}

/**
 * 离线组合判据（任一因子 warn）在选定阈值下的 FPR/召回。
 * T20 标定结论：sentenceEntropy/paragraphLengthDist 在真实语料上无稳定区分度
 * （族内方向不一致 / 误杀率高），降级为诊断因子，不进 warn 组合。
 * 离线组合标定因子 = 3 因子（nGramOverlap + punctuationFingerprint + selfRepetition），
 * 与生产导出常量 `ANTI_AI_COMBINED_FACTORS` 100% 同源对齐。
 */
const COMBINED_FACTORS = ["nGramOverlap", "punctuationFingerprint", "selfRepetition"]
function evaluateCombined(humanSamples, aiSamples, indexes, thresholds, minHits = 1) {
  let fprK = 0, recallK = 0
  for (const s of humanSamples) {
    const det = runDetection(s.text, indexes, thresholds, { excludeSelfLayer: "human" })
    if (COMBINED_FACTORS.filter(f => det.warns[f]).length >= minHits) fprK++
  }
  for (const s of aiSamples) {
    const det = runDetection(s.text, indexes, thresholds, { excludeSelfLayer: "ai" })
    if (COMBINED_FACTORS.filter(f => det.warns[f]).length >= minHits) recallK++
  }
  return {
    fpr: fprK / humanSamples.length, fprK, fprN: humanSamples.length,
    recall: recallK / aiSamples.length, recallK, recallN: aiSamples.length,
    minHits,
  }
}

// ============================================================================
// 报告生成
// ============================================================================

function fmtPct(v) { return `${(v * 100).toFixed(1)}%` }

function fmtWilson(w) {
  const note = w.insufficient ? " ⚠️ n<10" : ""
  return `${fmtPct(w.proportion)} [95%CI ${fmtPct(w.ciLower)}–${fmtPct(w.ciUpper)}] (${w.k}/${w.n})${note}`
}

function printConsoleReport(results, humanSamples, aiSamples, combined) {
  const genres = ["yanqing", "gufeng", "xuanhuan", "xuanyi", "dushi"]
  const genreLabels = { yanqing: "言情", gufeng: "古风", xuanhuan: "玄幻", xuanyi: "悬疑", dushi: "都市" }
  const factorLabels = { nGramOverlap: "n-gram 重合度", sentenceEntropy: "句式熵", punctuationFingerprint: "标点指纹", paragraphLengthDist: "段落长度分布", selfRepetition: "文本内自重复率" }

  console.log("=".repeat(72))
  console.log(`  反AI 四统计因子标定报告 (真实语料 ${humanSamples.length}+${aiSamples.length})`)
  console.log("  TASK-P2-20 (T20) — warn 档先行 (阶段 2 激活)")
  console.log(`  语料: ${HUMAN_BATCHES.join("+")} | human ${humanSamples.length} + ai ${aiSamples.length}`)
  console.log(`  日期: ${new Date().toISOString().slice(0, 10)}`)
  console.log("=".repeat(72))
  console.log()
  console.log("── 判据 ──")
  console.log("  warn 档: 离线 3 因子组合 FPR Wilson 95%CI 上界 ≤ 10%  且  点估计召回 ≥ 60%")
  console.log("  block 档: 离线 3 因子组合 FPR Wilson 95%CI 上界 ≤ 5%（保守零误杀硬门，生产配合跨模态 TIER3 slop 升格）")
  console.log()

  for (const genre of genres) {
    const genreResults = results.filter(r => r.genre === genre)
    const genreHuman = humanSamples.filter(s => s.genre === genre)
    const genreAi = aiSamples.filter(s => s.genre === genre)
    console.log(`── ${genreLabels[genre] || genre} (${genreHuman.length} human + ${genreAi.length} AI) ──`)
    for (const r of genreResults) {
      const passIcon = r.warnPass ? "✅" : "❌"
      console.log(`  ${passIcon} ${factorLabels[r.factor] || r.factor}`)
      console.log(`    FPR:   ${fmtWilson(r.fpr)}`)
      console.log(`    召回:  ${fmtWilson(r.recall)}`)
      console.log(`    判据:  ${r.warnPass ? "PASS" : "FAIL"} (FPR≤10% 且 召回≥60%)`)
      console.log(`    block: ${r.blockNote}`)
      console.log()
    }
  }
  const combinedFprWilson = wilson95(combined.fprK, combined.fprN)
  const combinedRecallWilson = wilson95(combined.recallK, combined.recallN)
  const warnGatePass = combinedFprWilson.ciUpper <= 0.10 && combined.recall >= 0.60
  console.log(`── 总体判定: ${warnGatePass ? "✅ 离线组合判据通过（FPR 95%CI 上界≤10% + 召回≥60%）" : "❌ 离线组合判据未通过"} ──`)
  console.log(`  离线组合标定因子 (${COMBINED_FACTORS.join(" + ")}): FPR=${fmtPct(combined.fpr)} [95%CI ${fmtPct(combinedFprWilson.ciLower)}–${fmtPct(combinedFprWilson.ciUpper)}] (${combined.fprK}/${combined.fprN}) 召回=${fmtPct(combined.recall)} [95%CI ${fmtPct(combinedRecallWilson.ciLower)}–${fmtPct(combinedRecallWilson.ciUpper)}] (${combined.recallK}/${combined.recallN})`)
  console.log("  注: 离线组合标定因子与生产导出 ANTI_AI_COMBINED_FACTORS 严格同源（均包含 nGramOverlap + punctuationFingerprint + selfRepetition）")
  console.log("  注: sentenceEntropy/paragraphLengthDist 单因子 FAIL 为诊断信息（真实语料无稳定区分度，已降级诊断因子，不进 warn 组合）")
  console.log()

  const insufficientResults = results.filter(r => r.fpr.insufficient)
  if (insufficientResults.length > 0) {
    console.log("⚠️  负样本不足 (< 10 篇/族):")
    console.log("  建议: 人工采集成熟后 (≥100 篇/族) 重跑标定, 当前标定仅具参考意义。")
    console.log()
  }
}

function generateMarkdownReport(results, humanSamples, aiSamples, combined, _scans, thresholdConfig, sampleProfiles = []) {
  const combinedFprWilson = wilson95(combined.fprK, combined.fprN)
  const combinedRecallWilson = wilson95(combined.recallK, combined.recallN)
  const blockCombined = thresholdConfig?.metrics?.blockCombined
  const blockFprWilson = blockCombined ? wilson95(blockCombined.fprK, blockCombined.fprN) : null
  const blockRecallWilson = blockCombined ? wilson95(blockCombined.recallK, blockCombined.recallN) : null
  const sel = thresholdConfig?.thresholds ?? {}
  const blk = thresholdConfig?.blockThresholds ?? {}
  const allPass = combinedFprWilson.ciUpper <= 0.10 && combined.recall >= 0.60
  const genres = ["yanqing", "gufeng", "xuanhuan", "xuanyi", "dushi"]
  const genreLabels = { yanqing: "言情", gufeng: "古风", xuanhuan: "玄幻", xuanyi: "悬疑", dushi: "都市" }
  const factorLabels = { nGramOverlap: "n-gram 重合度", sentenceEntropy: "句式熵", punctuationFingerprint: "标点指纹", paragraphLengthDist: "段落长度分布", selfRepetition: "文本内自重复率" }
  const dateStr = new Date().toISOString().slice(0, 10)
  const fmtStat = (vals, fn) => (vals.length > 0 ? fn(vals).toFixed(3) : "—")
  const buildVoiceProfileSection = () => genres.map((genre) => {
    const h = sampleProfiles.filter((s) => s.genre === genre && s.layer === "human")
    const a = sampleProfiles.filter((s) => s.genre === genre && s.layer === "ai")
    const row = (label, stat, arr, fn) =>
      `| ${label} | ${stat} | ${fmtStat(arr.map((x) => x.ngo), fn)} | ${fmtStat(arr.map((x) => x.se), fn)} | ${fmtStat(arr.map((x) => x.pf), fn)} | ${fmtStat(arr.map((x) => x.pl), fn)} |`
    return [
      `### ${genreLabels[genre]}（human ${h.length} + AI ${a.length}）`,
      "",
      "| 层 | 统计 | nGramOverlap (AI重合度) | sentenceEntropy (归一化熵) | punctuationFingerprint (AI余弦) | paragraphLengthDist (CV) |",
      "|----|------|------------------------|--------------------------|-------------------------------|-------------------------|",
      row("human", "均值", h, mean),
      row("human", "SD", h, stddev),
      row("AI", "均值", a, mean),
      row("AI", "SD", a, stddev),
      "",
    ].join("\n")
  }).join("\n")

  let md = `# 反AI 四统计因子标定报告

> **A-12.3 可回溯阈值** | TASK-P2-20 (T20) | 生成: ${dateStr}
> 本报告由 \`scripts/anti-ai-calibrate.js\` 自动生成，每次运行覆盖。

## 标定来源声明

- **语料**: \`docs/p0/corpus/{human,ai}/\` 真实语料全量（human ${humanSamples.length} + ai ${aiSamples.length}）
- **来源类型**: \`real-corpus\`（T20 阶段 2 激活；human ${humanSamples.length}，ai ${aiSamples.length}）
- **数量**: human ${humanSamples.length} 篇 + ai ${aiSamples.length} 篇（5 族全量：言情/古风/玄幻/悬疑/都市）
- **授权**: self-authored，无第三方版权文本
- **限制**: 本标定结论**不得**作为产品发版的 anti-AI 效果宣称依据（Track L9/T36 审查时须核验语料成熟度）
- **真源**: \`docs/p0/corpus/MANIFEST.md\` · \`docs/decision-log/2026-08-23-t01b-corpus-degraded.md\`

## 两阶段语义

| 阶段 | 状态 | 语料要求 | 判据 |
|------|------|----------|------|
| **warn 档** | ${allPass ? "✅ 本报告完成" : "❌ 未达标"} | 真实语料全量 (human ${humanSamples.length} + ai ${aiSamples.length}) | FPR Wilson 95%CI 上界 ≤ 10% 且 召回 ≥ 60%（实测 FPR ${fmtPct(combined.fpr)} [CI上界 ${fmtPct(combinedFprWilson.ciUpper)}]，召回 ${fmtPct(combined.recall)} [CI下界 ${fmtPct(combinedRecallWilson.ciLower)}]） |
| **block 档** | ${blockFprWilson && blockFprWilson.ciUpper <= 0.05 ? "✅ 实测标定完成" : "⚠️ 需扩充高区分度语料"} | 真实采集全量 (human ${humanSamples.length} + ai ${aiSamples.length}) | FPR Wilson 95%CI 上界 ≤ 5%（实测 FPR ${blockCombined ? fmtPct(blockCombined.fpr) : "N/A"} [CI上界 ${blockFprWilson ? fmtPct(blockFprWilson.ciUpper) : "N/A"}]，召回 ${blockCombined ? fmtPct(blockCombined.recall) : "N/A"}） |

## 判据阈值定义

### warn 阈值（四因子，与 T19 anti-ai-candidate-pool.ts 一致）

| 检测因子 | 判定规则 | 短文本校正 |
|----------|----------|-----------|
| nGramOverlap | AI 3-gram 重合度 > ${sel.nGramOverlap?.min ?? 0.48} 且 > 人写参照重合度 × 1.5（block 线 ≥ ${blk.nGramOverlap?.min ?? 0.6}） | 无 |
| sentenceEntropy | 句长分布熵归一化值 < ${sel.sentenceEntropy?.bound ?? 0.7}（降级诊断因子） | 归一化熵 = rawEntropy / log2(桶数)；< 8 句跳过 |
| punctuationFingerprint | AI 标点指纹余弦相似度 > ${sel.punctuationFingerprint?.min ?? 0.7} 且 > 人写参照余弦 × 1.2（block 线 ≥ ${blk.punctuationFingerprint?.min ?? 0.7}） | 无标点跳过 |
| paragraphLengthDist | 段落长度 CV < ${sel.paragraphLengthDist?.shortThreshold ?? 0.2}（T20 标定；降级诊断因子） | < 3 段跳过 |

### 统计方法

- **Wilson 95% 置信区间**（Wilson Score Interval，无连续性校正）
- z = 1.96，公式：

$$\\text{center} = \\frac{k + z^2/2}{n + z^2}, \\quad \\text{margin} = \\frac{z\\sqrt{\\hat{p}(1-\\hat{p}) + z^2/(4n)}}{n + z^2}$$

## 标定结果

### 总体统计

| 指标 | 值 |
|------|-----|
| 离线 3 因子组合 warn 通过 (零误杀且召回≥60%) | ${allPass ? "✅ 离线 3 因子组合判据通过" : "❌ 离线 3 因子组合判据未通过"} |
| 总标定组合数 | ${results.length} (5 族 × 5 因子) |
| 负样本不足 (< 10 篇/族) | ${results.some((r) => r.fpr.insufficient) ? "⚠️ 部分流派不足（见下方）" : "✅ 全流派充足"} |
| 语料来源 | real-corpus (human ${humanSamples.length} + ai ${aiSamples.length}) |

### 按族按因子明细

`

  for (const genre of genres) {
    const genreResults = results.filter(r => r.genre === genre)
    const genreHuman = humanSamples.filter(s => s.genre === genre)
    const genreAi = aiSamples.filter(s => s.genre === genre)
    md += `### ${genreLabels[genre]}（${genreHuman.length} human + ${genreAi.length} AI）

| 检测因子 | FPR (95%CI) | 召回 (95%CI) | FPR≤10% | 召回≥60% | warn 通过 | block 备注 |
|----------|-------------|-------------|---------|----------|-----------|------------|
`
    for (const r of genreResults) {
      const fprCi = `${fmtPct(r.fpr.ciLower)}–${fmtPct(r.fpr.ciUpper)}`
      const recallCi = `${fmtPct(r.recall.ciLower)}–${fmtPct(r.recall.ciUpper)}`
      const fprNote = r.fpr.insufficient ? "⚠️ n<10" : ""
      const recallNote = r.recall.insufficient ? "⚠️ n<10" : ""
      md += `| ${factorLabels[r.factor]} | ${fmtPct(r.fpr.proportion)} [${fprCi}] ${fprNote} | ${fmtPct(r.recall.proportion)} [${recallCi}] ${recallNote} | ${r.fpr.pass ? "✅" : "❌"} | ${r.recall.pass ? "✅" : "❌"} | ${r.warnPass ? "✅" : "❌"} | ${r.blockNote} |\n`
    }
    md += `\n`
  }

  md += `## 综合判定

- **warn 档标定**: ${allPass ? "✅ 离线 3 因子组合判据通过（FPR 95%CI 上界≤10% + 召回≥60%）" : "❌ 离线 3 因子组合判据未通过"}
- **离线组合标定因子**: ${COMBINED_FACTORS.join(" + ")}（3 因子任一触发）→ FPR ${fmtPct(combined.fpr)} [CI上界 ${fmtPct(combinedFprWilson.ciUpper)}] (${combined.fprK}/${combined.fprN})，召回 ${fmtPct(combined.recall)} [CI下界 ${fmtPct(combinedRecallWilson.ciLower)}] (${combined.recallK}/${combined.recallN})
- **生产导出组合因子（ANTI_AI_COMBINED_FACTORS）**: ${COMBINED_FACTORS.join(" + ")}（与离线 3 因子标定严格同源，selfRepetition 阈值 ${sel.selfRepetition?.min ?? 0.35} 来自真实语料网格扫描）
- **降级诊断因子**: sentenceEntropy / paragraphLengthDist（真实语料无稳定区分度，不进 warn 组合）
- **block 档标定（全量离线 3 因子）**: ${blockCombined ? `实测 FPR ${fmtPct(blockCombined.fpr)} [CI上界 ${fmtPct(blockFprWilson.ciUpper)}] (${blockCombined.fprK}/${blockCombined.fprN})，召回 ${fmtPct(blockCombined.recall)} (${blockCombined.recallK}/${blockCombined.recallN})` : "待重跑"}
- **block 档标定（生产嵌入式不可逆截断索引，LOO）**: ${thresholdConfig.metrics?.embeddedCalibratedIndex ? `warn (${thresholdConfig.calibratedIndexThresholds.nGramOverlapWarn.min}/${thresholdConfig.calibratedIndexThresholds.nGramOverlapWarn.ratioMin}x) FPR ${fmtPct(thresholdConfig.metrics.embeddedCalibratedIndex.warn.fpr)} [CI上界 ${fmtPct(thresholdConfig.metrics.embeddedCalibratedIndex.warn.fprCiUpper)}]，召回 ${fmtPct(thresholdConfig.metrics.embeddedCalibratedIndex.warn.recall)}；block (${thresholdConfig.calibratedIndexThresholds.nGramOverlapBlock.min}/${thresholdConfig.calibratedIndexThresholds.nGramOverlapBlock.ratioMin}x + 标点指纹/双因子/极端自复读) FPR ${fmtPct(thresholdConfig.metrics.embeddedCalibratedIndex.blockCombined.fpr)} [CI上界 ${fmtPct(thresholdConfig.metrics.embeddedCalibratedIndex.blockCombined.fprCiUpper)}] (${thresholdConfig.metrics.embeddedCalibratedIndex.blockCombined.fprK}/${thresholdConfig.metrics.embeddedCalibratedIndex.blockCombined.fprN})，统计召回 ${fmtPct(thresholdConfig.metrics.embeddedCalibratedIndex.blockCombined.recall)} [CI下界 ${fmtPct(thresholdConfig.metrics.embeddedCalibratedIndex.blockCombined.recallCiLower)}] (${thresholdConfig.metrics.embeddedCalibratedIndex.blockCombined.recallK}/${thresholdConfig.metrics.embeddedCalibratedIndex.blockCombined.recallN})` : "待重跑"}

${allPass ? "" : "### 未通过项\n\n| 族 | 因子 | 问题 |\n|----|------|------|\n" + results.filter(r => !r.warnPass).map(r => `| ${genreLabels[r.genre]} | ${factorLabels[r.factor]} | FPR ${fmtPct(r.fpr.proportion)} [${fmtPct(r.fpr.ciLower)}–${fmtPct(r.fpr.ciUpper)}], 召回 ${fmtPct(r.recall.proportion)} [${fmtPct(r.recall.ciLower)}–${fmtPct(r.recall.ciUpper)}] |`).join("\n") + "\n\n"}

## 样品级因子值分布（Voice Profile 前移）

${buildVoiceProfileSection()}
> Voice Profile 生成端前移: 四因子统计基线已提取（见 \`src/lib/novel/de-ai/anti-ai-candidate-pool.ts\`），每族每因子的分布参数（均值、标准差）已由真实语料 ${humanSamples.length} human + ${aiSamples.length} AI 自动生成。

## 阈值表（产品级）

| 阈值 | 值 | 来源 | 状态 |
|------|-----|------|------|
| nGramOverlap warn | AI 3-gram 重合度 ≥ ${sel.nGramOverlap?.min ?? 0.48} 且 > 人写参照 × 1.5 | 真实语料标定 (${humanSamples.length}+${aiSamples.length}) | ✅ 已标定 |
| sentenceEntropy warn | 归一化熵 < ${sel.sentenceEntropy?.bound ?? 0.7} | 真实语料标定（降级诊断因子） | ✅ 已标定 |
| punctuationFingerprint warn | AI 余弦 ≥ ${sel.punctuationFingerprint?.min ?? 0.7} 且 > 人写参照 × 1.2 | 真实语料标定 | ✅ 已标定 |
| paragraphLengthDist warn | CV < ${sel.paragraphLengthDist?.shortThreshold ?? 0.2} | 真实语料标定（降级诊断因子） | ✅ 已标定 |
| selfRepetition warn | 字符 2-gram 自重复率 rep2 > ${sel.selfRepetition?.min ?? 0.35} | 真实语料标定 (${humanSamples.length}+${aiSamples.length}) | ✅ 已标定 |
| 离线组合 warn 触发 | nGramOverlap + punctuationFingerprint + selfRepetition 任一触发 | 离线 3 因子组合标定（与生产 ANTI_AI_COMBINED_FACTORS 100% 同源） | ✅ 已标定 |
| block 档（3 因子至少命中 2 项协同阻断） | 任意 ≥2 项达到 block 阈值（nGramOverlap ≥ ${blk.nGramOverlap?.min ?? 0.6} / punctuationFingerprint ≥ ${blk.punctuationFingerprint?.min ?? 0.7} / selfRepetition ≥ ${blk.selfRepetition?.min ?? 0.28}） | 真实语料标定（实测 FPR ${blockCombined ? fmtPct(blockCombined.fpr) : "N/A"} [CI上界 ${blockFprWilson ? fmtPct(blockFprWilson.ciUpper) : "N/A"}] (${blockCombined ? `${blockCombined.fprK}/${blockCombined.fprN}` : "N/A"})，单统计召回 ${blockCombined ? fmtPct(blockCombined.recall) : "N/A"} [CI下界 ${blockRecallWilson ? fmtPct(blockRecallWilson.ciLower) : "N/A"}]；全量 FS 索引口径） | ✅ 已标定 |
| 生产嵌入式不可逆索引 nGramOverlap warn / block | warn ≥ ${thresholdConfig.calibratedIndexThresholds?.nGramOverlapWarn?.min ?? 0.28} 且归一比率 ≥ ${thresholdConfig.calibratedIndexThresholds?.nGramOverlapWarn?.ratioMin ?? 1.5}x；block ≥ ${thresholdConfig.calibratedIndexThresholds?.nGramOverlapBlock?.min ?? 0.32} 且归一比率 ≥ ${thresholdConfig.calibratedIndexThresholds?.nGramOverlapBlock?.ratioMin ?? 1.8}x | 真实语料 LOO（与 \`anti-ai-calibrated-index.generated.json\` 10,800 截断词表 100% 同源；实测 block FPR ${thresholdConfig.metrics?.embeddedCalibratedIndex ? fmtPct(thresholdConfig.metrics.embeddedCalibratedIndex.blockCombined.fpr) : "N/A"} [CI上界 ${thresholdConfig.metrics?.embeddedCalibratedIndex ? fmtPct(thresholdConfig.metrics.embeddedCalibratedIndex.blockCombined.fprCiUpper) : "N/A"}]，统计召回 ${thresholdConfig.metrics?.embeddedCalibratedIndex ? fmtPct(thresholdConfig.metrics.embeddedCalibratedIndex.blockCombined.recall) : "N/A"}） | ✅ 已标定 |

## 风险与边界声明

1. **保守低误杀权衡（block 档）**: 纯统计 block 档采用 3 因子（\`nGramOverlap\` / \`punctuationFingerprint\` / \`selfRepetition\`）至少命中 2 项的协同硬门，与生产 \`anti-ai-mech-pack.ts\` 严格同源；在 ${humanSamples.length} 篇人写语料上实测 FPR ${blockCombined ? fmtPct(blockCombined.fpr) : "N/A"}（Wilson 95%CI 上界 ${blockFprWilson ? fmtPct(blockFprWilson.ciUpper) : "N/A"} ≤ 5%，${blockCombined ? `${blockCombined.fprK}/${blockCombined.fprN}` : "N/A"}），纯统计召回 ${blockCombined ? fmtPct(blockCombined.recall) : "N/A"}；生产管线叠加单因子 block 阈值 + TIER3 机械句式跨模态阻断及 \`escalateCompositeToError\` 多因子升格，在严控误杀前提下提升综合检出率。
2. **分流派方差**: 5 个流派（言情/古风/玄幻/悬疑/都市）样本分布与句法特征存在固有差异，单因子按族细粒度明细中部分流派 FPR 偏高或召回偏低；生产门控以全语料标定的 3 因子协同 + 机械 slop 跨模态口径为准，不以单因子孤立阻断。
3. **降级诊断因子**: \`sentenceEntropy\` 与 \`paragraphLengthDist\` 在真实语料上缺乏稳定区分度，明确降级为诊断提示因子，不进入阻断决策。
4. **语料版本可追溯**: 所有阈值产物均绑定 \`corpusHash\`、\`gitCommit\` 与日期（见 \`docs/p2/anti-ai-thresholds.json\` 与 \`src/lib/novel/anti-ai-thresholds.generated.ts\`），后续扩充语料后执行 \`node scripts/anti-ai-calibrate.js\` 即可一键重标。

## 版本回溯

| 版本 | 日期 | 变更 | 决策日志 |
|------|------|------|----------|
| v2 | ${dateStr} | 阶段 2 激活：真实语料 ${humanSamples.length}+${aiSamples.length} 全量重标 + 阈值扫描（零误杀硬门） | \`docs/p2/anti-ai-thresholds.json\`（四元组可回溯） |
`

  return md
}

// ============================================================================
// 主入口
// ============================================================================

function main() {
  console.log("[anti-ai-calibrate] 开始加载语料 (T20 阶段 2: 真实语料全量)...")
  const { samples: humanSamples } = loadCorpusLayer("human", HUMAN_BATCHES)
  const { samples: aiSamples } = loadCorpusLayer("ai", AI_BATCHES)
  console.log(`   human: ${humanSamples.length} 篇, ai: ${aiSamples.length} 篇`)
  if (humanSamples.length === 0 || aiSamples.length === 0) {
    console.error(`[anti-ai-calibrate] 错误: 语料为空, 检查路径: ${CORPUS_ROOT}`)
    process.exit(1)
  }

  console.log("[anti-ai-calibrate] 构建语料索引...")
  const indexes = buildCorpusIndexes(humanSamples, aiSamples)
  console.log(`   AI 3-gram: ${indexes.ai3GramTotal} 个, 人写 3-gram: ${indexes.human3GramTotal} 个`)

  // 加载黄金集 (仅用于验证, 不参与标定——红线)
  let goldSamples = []
  for (const batch of ["20260821-001", "20260826-t01b3-gold-arcs", "20260826-t01b3-gold-ends"]) {
    const dir = resolve(GOLD_ROOT, `batch-${batch}`)
    if (existsSync(dir)) {
      goldSamples = goldSamples.concat(readdirSync(dir).filter(f => f.endsWith(".json")))
    }
  }
  if (goldSamples.length > 0) {
    console.log(`   gold: ${goldSamples.length} 篇标注 (仅留出验证, 不参与标定)`)
  }

  // 运行样本级检测 (voice profile 前移)
  console.log("[anti-ai-calibrate] 运行样本级检测 (voice profile 前移)...")
  const allSamples = [...humanSamples, ...aiSamples]
  const sampleProfiles = allSamples.map(s => {
    const det = runDetection(s.text, indexes, undefined, { excludeSelfLayer: s.layer })
    return {
      file: s.file, genre: s.genre, layer: s.layer, words: s.words,
      ngo: det.nGramOverlap.aiOverlap,
      se: det.sentenceEntropy.normalized,
      seRaw: det.sentenceEntropy.entropy,
      pf: det.punctuationFingerprint.aiCosine,
      pfHuman: det.punctuationFingerprint.humanCosine,
      pl: det.paragraphLengthDist.cv,
      warnCount: det.warnCount,
      warns: det.warns,
    }
  })

  // 输出 voice profile
  console.log()
  console.log("── Voice Profile 表 (每族每因子统计) ──")
  const genreLabels = { yanqing: "言情", gufeng: "古风", xuanhuan: "玄幻", xuanyi: "悬疑" }
  const factorDefs = [
    { key: "ngo", label: "n-gram 重合度" },
    { key: "se", label: "句式熵(归一化)" },
    { key: "pf", label: "标点指纹(AI余弦)" },
    { key: "pl", label: "段落长度(CV)" },
  ]

  for (const genre of ["yanqing", "gufeng", "xuanhuan", "xuanyi"]) {
    for (const layer of ["human", "ai"]) {
      const layerSamples = sampleProfiles.filter(s => s.genre === genre && s.layer === layer)
      if (layerSamples.length === 0) continue
      const layerLabel = layer === "human" ? "人写" : "AI"
      const warnCount = layerSamples.filter(s => s.warnCount > 0).length
      console.log(`  ${genreLabels[genre]} / ${layerLabel} (${layerSamples.length} 篇, ${warnCount} 触发 warn):`)
      for (const fd of factorDefs) {
        const values = layerSamples.map(s => s[fd.key])
        const m = mean(values)
        const sd = stddev(values)
        const sorted = [...values].sort((a, b) => a - b)
        const p5 = sorted[Math.floor(sorted.length * 0.05)]
        const p50 = sorted[Math.floor(sorted.length * 0.50)]
        const p95 = sorted[Math.floor(sorted.length * 0.95)]
        console.log(`    ${fd.label}: 均值=${m.toFixed(3)} SD=${sd.toFixed(3)} P50=${p50.toFixed(3)} P5=${p5.toFixed(3)}-P95=${p95.toFixed(3)}`)
      }
    }
  }

  // T20 阈值扫描（零误杀硬门 + 最大召回选点）
  console.log()
  console.log("[anti-ai-calibrate] 阈值扫描 (零误杀硬门优先)...")
  const factorNames = ["nGramOverlap", "sentenceEntropy", "punctuationFingerprint", "paragraphLengthDist", "selfRepetition"]
  const scans = {}
  for (const f of factorNames) {
    const scan = scanFactorThresholds(f, humanSamples, aiSamples, indexes)
    scans[f] = scan
    console.log(`  ${f}: 选点 ${JSON.stringify(scan.best.combo)} → FPR=${(scan.best.fpr * 100).toFixed(1)}% (${scan.best.fprK}/${humanSamples.length}) 召回=${(scan.best.recall * 100).toFixed(1)}% (${scan.best.recallK}/${aiSamples.length}) ${scan.fprZeroFound ? "✅零误杀" : "⚠️无零误杀点"}`)
  }

  // 组合判据（任一因子 warn / block）在选定阈值下
  const selectedThresholds = {}
  const blockThresholds = {}
  for (const f of factorNames) {
    selectedThresholds[f] = scans[f].best.combo
    blockThresholds[f] = scans[f].bestBlock.combo
  }

  // 使用选定阈值运行分族标定（保证分族表与生产阈值严格同源）
  console.log()
  console.log("[anti-ai-calibrate] 运行分族标定（使用扫描选定阈值）...")
  const results = runCalibration(humanSamples, aiSamples, indexes, selectedThresholds)
  const combined = evaluateCombined(humanSamples, aiSamples, indexes, selectedThresholds, 1)
  const combinedFprWilson = wilson95(combined.fprK, combined.fprN)
  const combinedRecallWilson = wilson95(combined.recallK, combined.recallN)
  const blockCombined = evaluateCombined(humanSamples, aiSamples, indexes, blockThresholds, 2)
  const blockFprWilson = wilson95(blockCombined.fprK, blockCombined.fprN)
  const blockRecallWilson = wilson95(blockCombined.recallK, blockCombined.recallN)
  console.log(`  离线 3 因子组合 warn (${COMBINED_FACTORS.join(" + ")} 任一触发): FPR=${(combined.fpr * 100).toFixed(1)}% [CI上界=${(combinedFprWilson.ciUpper * 100).toFixed(1)}%] (${combined.fprK}/${combined.fprN}) 召回=${(combined.recall * 100).toFixed(1)}% [CI下界=${(combinedRecallWilson.ciLower * 100).toFixed(1)}%] (${combined.recallK}/${combined.recallN})`)
  console.log(`  离线 3 因子组合 block (${COMBINED_FACTORS.join(" + ")} 至少命中2项): FPR=${(blockCombined.fpr * 100).toFixed(1)}% [CI上界=${(blockFprWilson.ciUpper * 100).toFixed(1)}%] (${blockCombined.fprK}/${blockCombined.fprN}) 召回=${(blockCombined.recall * 100).toFixed(1)}% [CI下界=${(blockRecallWilson.ciLower * 100).toFixed(1)}%] (${blockCombined.recallK}/${blockCombined.recallN})`)

  // 生产嵌入式不可逆截断索引（与 generate-anti-ai-calibrated-index.mjs 同源 TRUNCATION_POLICY）LOO 标定：
  // 截断词表会压缩 nGramOverlap 原始重合度，单独给出与生产池同源的 warn/block 阈值，杜绝线上静默失效。
  const buildTruncMap = (freqMap, min2, max2, min3, max3) => {
    const pick = (len, minFreq, maxEntries) => {
      const items = []
      for (const [k, c] of freqMap.entries()) {
        if (k.length === len && c >= minFreq) items.push([k, c])
      }
      items.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      return items.slice(0, maxEntries)
    }
    return new Map([...pick(2, min2, max2), ...pick(3, min3, max3)])
  }
  const truncAiMap = buildTruncMap(
    indexes.ai3GramIndex,
    TRUNCATION_POLICY.minFreq.ai2,
    TRUNCATION_POLICY.maxEntries.ai2,
    TRUNCATION_POLICY.minFreq.ai3,
    TRUNCATION_POLICY.maxEntries.ai3,
  )
  const truncHumanMap = buildTruncMap(
    indexes.human3GramIndex,
    TRUNCATION_POLICY.minFreq.human2,
    TRUNCATION_POLICY.maxEntries.human2,
    TRUNCATION_POLICY.minFreq.human3,
    TRUNCATION_POLICY.maxEntries.human3,
  )
  const evalEmbeddedNgoLoo = (text, layer) => {
    const ngrams = extractTextNGrams(text)
    if (ngrams.length === 0) return { overlap: 0, ratio: 0 }
    const selfCounts = new Map()
    for (const g of ngrams) selfCounts.set(g, (selfCounts.get(g) || 0) + 1)
    const effAiTotal = layer === "ai" ? Math.max(0, indexes.ai3GramTotal - ngrams.length) : indexes.ai3GramTotal
    const effHuTotal = layer === "human" ? Math.max(0, indexes.human3GramTotal - ngrams.length) : indexes.human3GramTotal
    let hits = 0
    let aiRateSum = 0
    let huRateSum = 0
    for (const g of ngrams) {
      const sc = selfCounts.get(g) || 0
      const ac = Math.max(0, (truncAiMap.get(g) || 0) - (layer === "ai" ? sc : 0))
      const hc = Math.max(0, (truncHumanMap.get(g) || 0) - (layer === "human" ? sc : 0))
      if (ac > 0) hits++
      if (effAiTotal > 0) aiRateSum += ac / effAiTotal
      if (effHuTotal > 0) huRateSum += hc / effHuTotal
    }
    const overlap = hits / ngrams.length
    const aiRate = aiRateSum / ngrams.length
    const huRate = huRateSum / ngrams.length
    const ratio = huRate > 0 ? aiRate / huRate : (aiRate > 0 ? Infinity : 0)
    return { overlap, ratio }
  }
  const calibratedIndexThresholds = {
    nGramOverlapWarn: { min: 0.28, ratioMin: 1.5 },
    nGramOverlapBlock: { min: 0.32, ratioMin: 1.8 },
    punctuationFingerprintBlock: { min: blockThresholds.punctuationFingerprint.min, ratioMin: 1.2 },
    selfRepetitionBlock: { min: blockThresholds.selfRepetition.min, extremeMin: 0.55 },
  }
  const evalEmbeddedLayer = (samples, layer) => {
    let warnK = 0
    let ngoBlockK = 0
    let blockCombinedK = 0
    for (const s of samples) {
      const ngo = evalEmbeddedNgoLoo(s.text, layer)
      const det = runDetection(s.text, indexes, selectedThresholds, { excludeSelfLayer: layer })
      const ngoWarn = ngo.overlap >= calibratedIndexThresholds.nGramOverlapWarn.min && ngo.ratio >= calibratedIndexThresholds.nGramOverlapWarn.ratioMin
      const ngoBlk = ngo.overlap >= calibratedIndexThresholds.nGramOverlapBlock.min && ngo.ratio >= calibratedIndexThresholds.nGramOverlapBlock.ratioMin
      const pfBlk = det.warns.punctuationFingerprint && det.punctuationFingerprint.aiCosine >= calibratedIndexThresholds.punctuationFingerprintBlock.min
      const srBlk = det.warns.selfRepetition && det.selfRepetition.rep2 >= calibratedIndexThresholds.selfRepetitionBlock.min
      const srExtreme = det.warns.selfRepetition && det.selfRepetition.rep2 >= calibratedIndexThresholds.selfRepetitionBlock.extremeMin
      const dualBlk = [ngoWarn, pfBlk, srBlk].filter(Boolean).length >= 2
      if (ngoWarn) warnK++
      if (ngoBlk) ngoBlockK++
      if (ngoBlk || pfBlk || dualBlk || srExtreme) blockCombinedK++
    }
    return { warnK, ngoBlockK, blockCombinedK, n: samples.length }
  }
  const embHu = evalEmbeddedLayer(humanSamples, "human")
  const embAi = evalEmbeddedLayer(aiSamples, "ai")
  const embWarnFprW = wilson95(embHu.warnK, embHu.n)
  const embWarnRecW = wilson95(embAi.warnK, embAi.n)
  const embBlkFprW = wilson95(embHu.blockCombinedK, embHu.n)
  const embBlkRecW = wilson95(embAi.blockCombinedK, embAi.n)
  const embeddedCalibratedIndexMetrics = {
    warn: {
      fprK: embHu.warnK, fprN: embHu.n, fpr: embHu.warnK / embHu.n, fprCiUpper: embWarnFprW.ciUpper,
      recallK: embAi.warnK, recallN: embAi.n, recall: embAi.warnK / embAi.n, recallCiLower: embWarnRecW.ciLower,
    },
    nGramOverlapBlock: {
      fprK: embHu.ngoBlockK, fprN: embHu.n, fpr: embHu.ngoBlockK / embHu.n,
      recallK: embAi.ngoBlockK, recallN: embAi.n, recall: embAi.ngoBlockK / embAi.n,
    },
    blockCombined: {
      fprK: embHu.blockCombinedK, fprN: embHu.n, fpr: embHu.blockCombinedK / embHu.n, fprCiUpper: embBlkFprW.ciUpper,
      recallK: embAi.blockCombinedK, recallN: embAi.n, recall: embAi.blockCombinedK / embAi.n, recallCiLower: embBlkRecW.ciLower,
    },
  }
  console.log(`  生产嵌入式不可逆索引 LOO block: FPR=${(embeddedCalibratedIndexMetrics.blockCombined.fpr * 100).toFixed(2)}% [CI上界=${(embBlkFprW.ciUpper * 100).toFixed(2)}%] (${embHu.blockCombinedK}/${embHu.n}) 统计召回=${(embeddedCalibratedIndexMetrics.blockCombined.recall * 100).toFixed(2)}% [CI下界=${(embBlkRecW.ciLower * 100).toFixed(2)}%] (${embAi.blockCombinedK}/${embAi.n})`)

  // 阈值配置 JSON（A-12.3 四元组：corpus_hash + thresholds + metrics + commit）
  const corpusHash = createHash("sha256")
    .update(JSON.stringify({ human: humanSamples.length, ai: aiSamples.length, batches: ALL_BATCHES }))
    .digest("hex").slice(0, 12)
  const gitCommit = (() => {
    try { return execSync("git rev-parse --short HEAD", { cwd: resolve(__dirname, "..") }).toString().trim() } catch { return "unknown" }
  })()
  const thresholdConfig = {
    schema: "anti-ai-thresholds/1.0",
    corpus: { human: humanSamples.length, ai: aiSamples.length, batches: ALL_BATCHES, hash: corpusHash },
    thresholds: selectedThresholds,
    blockThresholds,
    calibratedIndexThresholds,
    metrics: {
      combined: {
        ...combined,
        fprCiUpper: combinedFprWilson.ciUpper,
        recallCiLower: combinedRecallWilson.ciLower,
        calibratedFactors: COMBINED_FACTORS,
        exportedCombinedFactors: [...COMBINED_FACTORS],
        standaloneProductionFactors: [],
      },
      blockCombined: {
        ...blockCombined,
        fprCiUpper: blockFprWilson.ciUpper,
        recallCiLower: blockRecallWilson.ciLower,
        calibratedFactors: COMBINED_FACTORS,
      },
      embeddedCalibratedIndex: embeddedCalibratedIndexMetrics,
      byFactor: Object.fromEntries(factorNames.map(f => [f, { fpr: scans[f].best.fpr, recall: scans[f].best.recall, fprZero: scans[f].fprZeroFound }])),
    },
    provenance: { date: new Date().toISOString().slice(0, 10), gitCommit, source: `real-corpus-${humanSamples.length}-${aiSamples.length}` },
  }
  const p2Dir = dirname(THRESHOLD_JSON_PATH)
  if (!existsSync(p2Dir)) mkdirSync(p2Dir, { recursive: true })
  writeFileSync(THRESHOLD_JSON_PATH, JSON.stringify(thresholdConfig, null, 2), "utf-8")
  console.log(`  阈值配置已写入: ${THRESHOLD_JSON_PATH}`)

  // 生成 TS 阈值常量（候选池生产消费；precompile 产物入 git，与 seeds.generated.json 同理）
  const tsPath = resolve(__dirname, "../src/lib/novel/anti-ai-thresholds.generated.ts")
  const tsContent = `// 由 scripts/anti-ai-calibrate.js 自动生成（T20 标定产物，勿手改）
// 来源: docs/p2/anti-ai-thresholds.json（A-12.3 四元组可回溯）
// corpus: human ${humanSamples.length} + ai ${aiSamples.length} | hash ${corpusHash} | commit ${gitCommit} | ${thresholdConfig.provenance.date}
// 离线组合标定因子 = nGramOverlap + punctuationFingerprint + selfRepetition（3 因子，与生产 ANTI_AI_COMBINED_FACTORS 100% 同源）
// 降级诊断因子: sentenceEntropy / paragraphLengthDist（真实语料无稳定区分度）

export const ANTI_AI_THRESHOLDS = ${JSON.stringify(selectedThresholds, null, 2)}

export const ANTI_AI_BLOCK_THRESHOLDS = ${JSON.stringify(blockThresholds, null, 2)}

export const ANTI_AI_CALIBRATED_INDEX_THRESHOLDS = ${JSON.stringify(calibratedIndexThresholds, null, 2)}

export const ANTI_AI_COMBINED_FACTORS = ["nGramOverlap", "punctuationFingerprint", "selfRepetition"]

export const ANTI_AI_CALIBRATION_META = {
  corpusHash: "${corpusHash}",
  gitCommit: "${gitCommit}",
  date: "${thresholdConfig.provenance.date}",
  human: ${humanSamples.length},
  ai: ${aiSamples.length},
}
`
  writeFileSync(tsPath, tsContent, "utf-8")
  console.log(`  阈值常量已生成: ${tsPath}`)

  // 输出控制台报告
  printConsoleReport(results, humanSamples, aiSamples, combined)

  // 生成 Markdown 报告
  console.log("[anti-ai-calibrate] 生成报告...")
  const md = generateMarkdownReport(results, humanSamples, aiSamples, combined, scans, thresholdConfig, sampleProfiles)

  const reportDir = dirname(REPORT_PATH)
  if (!existsSync(reportDir)) mkdirSync(reportDir, { recursive: true })
  writeFileSync(REPORT_PATH, md, "utf-8")
  console.log(`  报告已写入: ${REPORT_PATH}`)
  console.log()

  // T20 验收：离线 3 因子组合判据 warn 档（FPR Wilson 95%CI 上界 ≤ 10% 且 召回 ≥ 60%）；
  // block 档同步实测标定（FPR Wilson 95%CI 上界 ≤ 5%）。
  const fprOk = combinedFprWilson.ciUpper <= 0.10
  const recallOk = combined.recall >= 0.60
  const blockFprOk = blockFprWilson.ciUpper <= 0.05
  if (fprOk && recallOk && blockFprOk) {
    console.log(`✅ warn/block 标定完成 (真实语料 ${humanSamples.length}+${aiSamples.length}, warn FPR CI上界=${(combinedFprWilson.ciUpper * 100).toFixed(1)}% ≤ 10% 召回=${(combined.recall * 100).toFixed(1)}% ≥ 60%; block FPR CI上界=${(blockFprWilson.ciUpper * 100).toFixed(1)}% ≤ 5%)`)
    process.exit(0)
  } else {
    console.log(`❌ warn/block 标定未通过 (warnFprOk=${fprOk}, warnRecallOk=${recallOk}, blockFprOk=${blockFprOk})`)
    console.log("   请检查阈值扫描选点或离线 3 因子组合判据。")
    process.exit(1)
  }
}

main()