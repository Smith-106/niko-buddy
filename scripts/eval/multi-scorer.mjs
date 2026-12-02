#!/usr/bin/env node
/**
 * multi-scorer.mjs — G4 离线多评分器聚合与人工真值偏差校准 CLI。
 *
 * Node >=23.6 原生 TypeScript 类型剥离直接导入 eval-harness/novel-eval/multi-scorer.ts
 * （零逻辑镜像）。
 *
 * 用法:
 *   npm run eval:multi-scorer
 *   node scripts/eval/multi-scorer.mjs --ballots <path> --human-truth <path> [--out <path>] [--json]
 *
 * 退出码:
 *   0 = 评估完成（productHardGate=false）
 *   1 = 参数错误或输入数据非法
 *   2 = 文件读写异常
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const QMAI_ROOT = resolve(SCRIPT_DIR, "../..")
const DEFAULT_BALLOTS_PATH = join(QMAI_ROOT, "eval-harness", "novel-eval", "fixtures", "multi-scorer-ballots.fixture.json")
const DEFAULT_HUMAN_TRUTH_PATH = join(QMAI_ROOT, "eval-harness", "novel-eval", "fixtures", "human-truth-sample.fixture.json")

const { evaluateMultiScorerDataset } = await import("../../eval-harness/novel-eval/multi-scorer.ts")

function usage() {
  return `multi-scorer.mjs — G4 offline multi-scorer aggregation + human-truth calibration

Usage:
  node scripts/eval/multi-scorer.mjs [--ballots <json>] [--human-truth <json>] [--out <json>] [--json] [--help]

Defaults:
  --ballots      eval-harness/novel-eval/fixtures/multi-scorer-ballots.fixture.json
  --human-truth  eval-harness/novel-eval/fixtures/human-truth-sample.fixture.json`
}

export function parseCliArgs(argv) {
  const args = {
    ballots: DEFAULT_BALLOTS_PATH,
    humanTruth: DEFAULT_HUMAN_TRUTH_PATH,
    out: undefined,
    json: false,
    help: false,
    badArg: undefined,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--help" || token === "-h") args.help = true
    else if (token === "--json") args.json = true
    else if (token === "--ballots") {
      const next = argv[++i]
      if (!next) { args.badArg = "--ballots requires a path"; break }
      args.ballots = resolve(process.cwd(), next)
    } else if (token === "--human-truth") {
      const next = argv[++i]
      if (!next) { args.badArg = "--human-truth requires a path"; break }
      args.humanTruth = resolve(process.cwd(), next)
    } else if (token === "--out") {
      const next = argv[++i]
      if (!next) { args.badArg = "--out requires a path"; break }
      args.out = resolve(process.cwd(), next)
    } else {
      args.badArg = `unknown argument: ${token}`
      break
    }
  }
  return args
}

function readJsonFile(filePath, label) {
  let raw
  try {
    raw = readFileSync(filePath, "utf8")
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw Object.assign(new Error(`failed to read ${label} (${filePath}): ${msg}`), { exitCode: 2 })
  }
  try {
    return JSON.parse(raw)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw Object.assign(new Error(`invalid JSON in ${label} (${filePath}): ${msg}`), { exitCode: 1 })
  }
}

function main() {
  const args = parseCliArgs(process.argv.slice(2))
  if (args.badArg) {
    process.stderr.write(`[multi-scorer] ${args.badArg}\n${usage()}\n`)
    process.exit(1)
  }
  if (args.help) {
    process.stdout.write(`${usage()}\n`)
    process.exit(0)
  }

  let ballotsData
  let humanTruthData
  try {
    ballotsData = readJsonFile(args.ballots, "ballots")
    humanTruthData = args.humanTruth ? readJsonFile(args.humanTruth, "human-truth") : { samples: [] }
  } catch (err) {
    process.stderr.write(`[multi-scorer] ${err.message}\n`)
    process.exit(typeof err.exitCode === "number" ? err.exitCode : 2)
  }

  const ballots = Array.isArray(ballotsData) ? ballotsData : ballotsData?.ballots
  const humanTruth = Array.isArray(humanTruthData) ? humanTruthData : humanTruthData?.samples ?? []
  if (!Array.isArray(ballots) || ballots.length === 0) {
    process.stderr.write("[multi-scorer] ballots must be a non-empty array\n")
    process.exit(1)
  }
  if (!Array.isArray(humanTruth)) {
    process.stderr.write("[multi-scorer] human-truth samples must be an array\n")
    process.exit(1)
  }

  const report = evaluateMultiScorerDataset({ ballots, humanTruth })

  if (args.out) {
    try {
      mkdirSync(dirname(args.out), { recursive: true })
      writeFileSync(args.out, JSON.stringify(report, null, 2) + "\n", "utf8")
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      process.stderr.write(`[multi-scorer] failed to write report (${args.out}): ${msg}\n`)
      process.exit(2)
    }
  }

  if (args.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n")
    process.exit(0)
  }

  const lines = [
    `[multi-scorer] chapters=${report.chapterCount} scorers=${report.scorerIds.join(",")} productHardGate=${report.productHardGate}`,
    `[multi-scorer] gatePriority=${report.gatePriority}`,
    `[multi-scorer] corpusMedian overall=${report.corpusSummary.overallMedian} calibrated=${report.corpusSummary.calibratedOverallMedian} thrill=${report.corpusSummary.thrillMedian} pacing=${report.corpusSummary.pacingMedian}`,
    `[multi-scorer] p0VetoedChapters=${report.p0VetoedChapters.length > 0 ? report.p0VetoedChapters.join(",") : "none"}`,
    `[multi-scorer] humanCalibration n=${report.humanCalibration.sampleCount} overallBias=${report.humanCalibration.dimensions.overall.meanBias} overallMAE=${report.humanCalibration.dimensions.overall.mae} overallSpearman=${report.humanCalibration.dimensions.overall.spearman}`,
    `[multi-scorer] targetedDiagnostics thrillBelow=${report.targetedDiagnostics.thrill.belowTargetChapters.map((c) => `${c.chapterId}(${c.median})`).join(",") || "none"} pacingBelow=${report.targetedDiagnostics.pacing.belowTargetChapters.map((c) => `${c.chapterId}(${c.median})`).join(",") || "none"}`,
  ]
  process.stdout.write(lines.join("\n") + "\n")
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  (resolve(process.argv[1]) === fileURLToPath(import.meta.url) ||
    (process.platform === "win32" &&
      resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()))

if (isDirectRun) {
  main()
}
