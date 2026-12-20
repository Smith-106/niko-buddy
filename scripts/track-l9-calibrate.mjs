#!/usr/bin/env node
/**
 * Track L9 跨模型判官校准 CLI 报告器（PAT-G2 零镜像，直接调用 l9-pairwise-calibrator.ts 真源）。
 *
 * 用法：
 *   node scripts/track-l9-calibrate.mjs --self-check
 *   node scripts/track-l9-calibrate.mjs --input path/to/eval-samples.json
 *
 * 严格遵守 Track A/L9 门控优先级（Consistency P0 > Anti-AI P1 > Quality P2）；
 * 不会编造真实 LLM 评分，仅对传入的真实或离线自检夹具样本执行确定性校准与核验。
 */

import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { registerHooks } from "node:module"
import { spawnSync } from "node:child_process"

const SELF_PATH = resolve(fileURLToPath(import.meta.url))

function isDirectCliInvocation() {
  if (typeof process.argv[1] !== "string" || process.argv[1].length === 0) return false
  const entryPath = resolve(process.argv[1])
  return process.platform === "win32"
    ? entryPath.toLowerCase() === SELF_PATH.toLowerCase()
    : entryPath === SELF_PATH
}

// Node >=23.6 原生 TS type-stripping：解析无后缀相对 .ts 导入，直引 TS 真源
if (isDirectCliInvocation()) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!specifier.startsWith(".")) return nextResolve(specifier, context)
      try {
        return nextResolve(specifier, context)
      } catch {
        const base = fileURLToPath(new URL(specifier, context.parentURL))
        const candidates = [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]
        for (const c of candidates) {
          if (existsSync(c)) return nextResolve(`file://${c.replace(/\\/g, "/")}`, context)
        }
        throw new Error(`cannot resolve ${specifier} from ${context.parentURL}`)
      }
    },
  })
}

const { L9_DIMENSIONS, evaluateTrackL9Readiness } = await import(
  "../src/lib/novel/governance/l9-pairwise-calibrator.ts"
)

function buildUniformScores(value) {
  return Object.fromEntries(L9_DIMENSIONS.map((d) => [d, value]))
}

function buildSelfCheckFixtures() {
  const positiveSamples = []
  for (const [ch, base] of [
    ["ch01", 9.1],
    ["ch02", 9.2],
    ["ch03", 9.3],
    ["ch04", 9.4],
    ["ch05", 9.5],
  ]) {
    for (let i = 0; i < 3; i += 1) {
      positiveSamples.push({
        chapterId: ch,
        judgeModel: "judge-family-a",
        sampleIndex: i,
        scores: buildUniformScores(base),
      })
      positiveSamples.push({
        chapterId: ch,
        judgeModel: "judge-family-b",
        sampleIndex: i,
        scores: buildUniformScores(base - 1.2),
      })
    }
  }
  const chapters = ["ch01", "ch02", "ch03", "ch04", "ch05"]
  const anchors = {
    ch01: buildUniformScores(9.1),
    ch02: buildUniformScores(9.2),
    ch03: buildUniformScores(9.3),
    ch04: buildUniformScores(9.4),
    ch05: buildUniformScores(9.5),
  }
  const mechanicalGates = chapters.map((chapterId) => ({
    chapterId,
    consistencyPassed: true,
    antiAiPassed: true,
    fullContextWindow: true,
  }))
  const pairwiseComparisons = [
    { chapterA: "ch05", chapterB: "ch04", winner: "A", judgeModel: "judge-family-a" },
    { chapterA: "ch04", chapterB: "ch03", winner: "A", judgeModel: "judge-family-a" },
    { chapterA: "ch03", chapterB: "ch02", winner: "A", judgeModel: "judge-family-b" },
    { chapterA: "ch02", chapterB: "ch01", winner: "A", judgeModel: "judge-family-b" },
  ]

  const positive = { samples: positiveSamples, anchors, mechanicalGates, pairwiseComparisons }

  // 负例 1：仅 1 位判官（触发 minDistinctJudges 阻断）
  const singleJudgeNegative = {
    samples: positiveSamples.filter((s) => s.judgeModel === "judge-family-a"),
    anchors,
    mechanicalGates,
  }

  // 负例 2：P0 Consistency 失败（即使文学分达标仍不可覆盖）
  const p0FailNegative = {
    samples: positiveSamples,
    anchors,
    mechanicalGates: mechanicalGates.map((g, idx) =>
      idx === 0 ? { ...g, consistencyPassed: false } : g,
    ),
  }

  // 负例 3：跨判官校准后排序/分差仍显著不一致（触发 CALIBRATED_AGREEMENT_FAILED）
  const disagreementSamples = []
  for (const [ch, aVal, bVal] of [
    ["ch01", 9.6, 8.1],
    ["ch02", 9.4, 8.5],
    ["ch03", 9.1, 9.1],
    ["ch04", 8.8, 9.5],
    ["ch05", 8.5, 9.8],
  ]) {
    for (let i = 0; i < 3; i += 1) {
      disagreementSamples.push({
        chapterId: ch,
        judgeModel: "judge-family-a",
        sampleIndex: i,
        scores: buildUniformScores(aVal),
      })
      disagreementSamples.push({
        chapterId: ch,
        judgeModel: "judge-family-b",
        sampleIndex: i,
        scores: buildUniformScores(bVal),
      })
    }
  }
  const agreementNegative = {
    samples: disagreementSamples,
    mechanicalGates,
  }

  return { positive, singleJudgeNegative, p0FailNegative, agreementNegative }
}

function runSelfCheck() {
  const { positive, singleJudgeNegative, p0FailNegative, agreementNegative } = buildSelfCheckFixtures()

  const posReport = evaluateTrackL9Readiness(positive)
  if (
    posReport.verdict !== "PASS" ||
    !posReport.calibratedAgreement.passed ||
    posReport.pairwiseRanking.length !== 5 ||
    posReport.pairwiseRanking[0].chapterId !== "ch05"
  ) {
    console.error("track-l9-calibrate self-check FAILED (positive case):", posReport)
    process.exit(1)
  }

  const singleJudgeReport = evaluateTrackL9Readiness(singleJudgeNegative)
  if (
    singleJudgeReport.verdict !== "RELEASE_BLOCKED" ||
    !singleJudgeReport.blockReasons.some((r) => r.startsWith("INSUFFICIENT_JUDGES:"))
  ) {
    console.error("track-l9-calibrate self-check FAILED (single-judge negative):", singleJudgeReport)
    process.exit(1)
  }

  const p0FailReport = evaluateTrackL9Readiness(p0FailNegative)
  if (
    p0FailReport.verdict !== "RELEASE_BLOCKED" ||
    !p0FailReport.blockReasons.includes("P0_CONSISTENCY_FAILED:ch01")
  ) {
    console.error("track-l9-calibrate self-check FAILED (P0 gate negative):", p0FailReport)
    process.exit(1)
  }

  const disagreementReport = evaluateTrackL9Readiness(agreementNegative)
  if (
    disagreementReport.verdict !== "RELEASE_BLOCKED" ||
    !disagreementReport.blockReasons.some((r) => r.startsWith("CALIBRATED_AGREEMENT_FAILED:"))
  ) {
    console.error("track-l9-calibrate self-check FAILED (cross-judge agreement negative):", disagreementReport)
    process.exit(1)
  }

  // 断言 CLI 负例退出码精确为 1
  const negCli = spawnSync(process.execPath, [SELF_PATH, "--self-check-negative"], {
    encoding: "utf8",
  })
  if (negCli.status !== 1) {
    console.error(
      `track-l9-calibrate self-check FAILED: expected negative CLI exit code 1, got ${negCli.status}`,
      negCli.stderr,
    )
    process.exit(1)
  }

  console.log(
    JSON.stringify(
      {
        selfCheck: "PASS",
        sourceOfTruth: "src/lib/novel/governance/l9-pairwise-calibrator.ts#evaluateTrackL9Readiness",
        negativeAssertions: {
          singleJudgeBlocked: true,
          p0ConsistencyBlocked: true,
          crossJudgeDisagreementBlocked: true,
          negativeCliExitCode: negCli.status,
        },
        ...posReport,
      },
      null,
      2,
    ),
  )
}

if (isDirectCliInvocation()) {
  const args = process.argv.slice(2)
  if (args.includes("--self-check")) {
    runSelfCheck()
  } else if (args.includes("--self-check-negative")) {
    const { p0FailNegative } = buildSelfCheckFixtures()
    const report = evaluateTrackL9Readiness(p0FailNegative)
    console.log(JSON.stringify(report, null, 2))
    process.exit(report.verdict === "PASS" ? 0 : 1)
  } else {
    const inputIdx = args.indexOf("--input")
    if (inputIdx === -1 || !args[inputIdx + 1]) {
      console.error(
        "Usage: node scripts/track-l9-calibrate.mjs --self-check | --input <file.json>",
      )
      process.exit(2)
    }
    const payload = JSON.parse(readFileSync(args[inputIdx + 1], "utf8"))
    const report = evaluateTrackL9Readiness(payload)
    console.log(JSON.stringify(report, null, 2))
    if (report.verdict !== "PASS") process.exit(1)
  }
}
