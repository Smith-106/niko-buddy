#!/usr/bin/env node
/**
 * run-coverage.mjs — 全量测试覆盖率门禁执行器与只升不降棘轮（R-P1-5）
 *
 * 机制：
 *   1. 将重型单测 `src/components/graph/graph-view.spec.tsx` 与全仓静态扫描单测
 *      （`check-consistency.spec.mjs`、`check-size-ratchet.spec.mjs`）剥离至各自独立的
 *      串行分片轮运行，零测试文件排除；
 *   2. 各分片携带 `--coverage --reporter=blob` 输出分片数据（分片轮临时将阈值覆盖为 0，
 *      避免单分片未覆盖全仓代码而误报）；
 *   3. 最终合并轮执行 `vitest --merge-reports .vitest-reports --coverage`，不传入任何
 *      thresholds 覆盖参数，始终以 `vite.config.ts` 内的 99.9 / 97 / 99.5 / 99.9 为真源；
 *   4. 支持 `--baseline <path>`（`npm run test:coverage:ratchet`）执行「只升不降」防回退棘轮
 *      与 58 号 C 共识硬地板（80 / 75 / 80 / 80）双校验，避免历史缺口造成永久红灯的同时严防任何回退。
 *
 * 用法：
 *   node scripts/run-coverage.mjs
 *   node scripts/run-coverage.mjs --baseline scripts/coverage-baseline.json
 *   node scripts/run-coverage.mjs --strict-target [--from-summary coverage/coverage-summary.json]
 *   node scripts/run-coverage.mjs --write-baseline [--from-summary coverage/coverage-summary.json]
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
export const BLOB_DIR_REL = ".vitest-reports"
export const DEFAULT_BASELINE_REL_PATH = "scripts/coverage-baseline.json"
export const SUMMARY_REL_PATH = "coverage/coverage-summary.json"
export const COVERAGE_DIMENSIONS = ["statements", "branches", "functions", "lines"]

// 与 vite.config.ts:210-213 严格同步的目标覆盖率阈值（run-coverage.spec.mjs 校验防漂移）
export const TARGET_THRESHOLDS = {
  statements: 99.9,
  branches: 97,
  functions: 99.5,
  lines: 99.9,
}

// 58 号 C 共识硬地板（vite.config.ts:209）：四维任何情况下均不得跌破 80/75/80/80
export const CONSENSUS_FLOOR_THRESHOLDS = {
  statements: 80,
  branches: 75,
  functions: 80,
  lines: 80,
}

export const SERIAL_SCAN_SPECS = [
  "scripts/check-consistency.spec.mjs",
  "scripts/check-size-ratchet.spec.mjs",
  "scripts/check-silent-catch.spec.mjs",
  "scripts/eval-gov-gate.spec.mjs",
  "src/i18n/no-hardcoded-cjk-anchors.spec.ts",
]

const SHARED_EXCLUDES = [
  "**/*.real-llm.test.ts",
  "**/*.real-llm.spec.ts",
  "**/*.bench.ts",
  "**/archive/**",
  "**/.worktrees/**",
  "**/.codex-temp/**",
  "**/superpowers-main/**",
  "**/SKILL/**",
  "**/superpowers/**",
  "scripts/l9-*",
]

const SHARD_ZERO_THRESHOLDS = [
  "--coverage.thresholds.statements=0",
  "--coverage.thresholds.branches=0",
  "--coverage.thresholds.functions=0",
  "--coverage.thresholds.lines=0",
]

const DEFAULT_BASELINE_NOTE =
  "含 graph-view.spec.tsx 与 scripts 扫描单测串行合并后的真实全仓基线；未达 vite.config.ts 目标阈值 99.9/97/99.5/99.9，系 e425f0b4 后 CI 未接覆盖率门禁期间累积的历史缺口（只升不降防回退棘轮，达标后移除 --baseline）。"

/**
 * 构造覆盖率执行四步曲对应的 Vitest CLI argv 数组（供 npx 调用）：
 *   1. 主轮（并发排除 graph-view.spec.tsx 与重型全仓扫描单测）
 *   2. graph-view 串行轮（禁用文件并发，防 OOM）
 *   3. scripts 扫描串行轮（禁用文件并发，防 V8 插桩 4-worker I/O 争抢超时）
 *   4. 合并轮（合并三份 blob 分片并应用 vite.config.ts 原生阈值）
 */
export function buildCoverageSteps({ zeroMergeThresholds = false } = {}) {
  const mainStep = [
    "vitest",
    "run",
    ...SHARED_EXCLUDES.map((pattern) => `--exclude=${pattern}`),
    "--exclude=**/graph-view.spec.tsx",
    ...SERIAL_SCAN_SPECS.map((pattern) => `--exclude=${pattern}`),
    "--coverage",
    ...SHARD_ZERO_THRESHOLDS,
    "--reporter=blob",
    `--outputFile=${BLOB_DIR_REL}/blob-main.json`,
  ]

  const graphViewStep = [
    "vitest",
    "run",
    "src/components/graph/graph-view.spec.tsx",
    "--no-file-parallelism",
    "--coverage",
    ...SHARD_ZERO_THRESHOLDS,
    "--reporter=blob",
    `--outputFile=${BLOB_DIR_REL}/blob-graph-view.json`,
  ]

  const scriptsScanStep = [
    "vitest",
    "run",
    ...SERIAL_SCAN_SPECS,
    "--no-file-parallelism",
    "--coverage",
    ...SHARD_ZERO_THRESHOLDS,
    "--reporter=blob",
    `--outputFile=${BLOB_DIR_REL}/blob-scripts-scan.json`,
  ]

  // 严格无参模式继承 vite.config.ts 原生阈值；棘轮/写基线/strict-target 模式下将 merge 阈值临时覆写为 0，
  // 使 mergeStatus !== 0 恒代表真实合并崩溃（OOM/SIGKILL/报告损坏）并无条件 fail-closed（#203.4）。
  const mergeStep = [
    "vitest",
    "--merge-reports",
    BLOB_DIR_REL,
    "--coverage",
    ...(zeroMergeThresholds ? SHARD_ZERO_THRESHOLDS : []),
  ]

  return [mainStep, graphViewStep, scriptsScanStep, mergeStep]
}

function readDimensionPct(container, key) {
  if (!container || typeof container !== "object") return null
  const raw = container[key]
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 100) {
    return raw
  }
  if (raw && typeof raw === "object" && typeof raw.pct === "number" && Number.isFinite(raw.pct) && raw.pct >= 0 && raw.pct <= 100) {
    return raw.pct
  }
  return null
}

/**
 * 兼容解析 `coverage-summary.json` 的 `total` 对象与扁平阈值对象。
 * 任意维度缺失或非有限数值均返回 null（fail-closed）。
 */
export function extractCoverageMetrics(summaryTotal) {
  if (!summaryTotal || typeof summaryTotal !== "object") return null
  const out = {}
  for (const key of COVERAGE_DIMENSIONS) {
    const pct = readDimensionPct(summaryTotal, key)
    if (pct === null) return null
    out[key] = pct
  }
  return out
}

function extractCoverageCounts(summaryTotal) {
  if (!summaryTotal || typeof summaryTotal !== "object") return null
  const counts = {}
  for (const key of COVERAGE_DIMENSIONS) {
    const raw = summaryTotal[key]
    if (!raw || typeof raw !== "object" || typeof raw.covered !== "number" || typeof raw.total !== "number") {
      return null
    }
    counts[key] = { covered: raw.covered, total: raw.total }
  }
  return counts
}

/**
 * 校验实测覆盖率是否守住基线（「只升不降」）及 58 号 C 共识地板（80/75/80/80）。
 */
export function validateCoverageRatchet(
  actualTotal,
  baseline,
  { target = TARGET_THRESHOLDS, floor = CONSENSUS_FLOOR_THRESHOLDS } = {},
) {
  const details = []
  const improved = []
  const actual = {}
  let allActualValid = true
  let allTargetMet = true

  for (const key of COVERAGE_DIMENSIONS) {
    const a = readDimensionPct(actualTotal, key)
    const b = readDimensionPct(baseline, key)
    const f = readDimensionPct(floor, key)
    const t = readDimensionPct(target, key)

    if (a === null) {
      allActualValid = false
      allTargetMet = false
      details.push(`实测覆盖率缺少或无效: ${key}`)
      continue
    }
    actual[key] = a

    if (t === null || a < t) {
      allTargetMet = false
    }
    if (f === null) {
      details.push(`共识地板配置无效: ${key}`)
      continue
    }
    if (a < f) {
      details.push(`覆盖率跌破共识地板: ${key} = ${a}% < 地板 ${f}%`)
    }
    if (b === null) {
      details.push(`基线覆盖率缺少或无效: ${key}`)
      continue
    }
    if (a < b) {
      details.push(`覆盖率回退: ${key} = ${a}% < 基线 ${b}%（只升不降）`)
    } else if (a > b) {
      improved.push(`覆盖率提升: ${key} = ${a}% > 基线 ${b}%（可执行 --write-baseline 收紧）`)
    }
  }

  return {
    ok: details.length === 0,
    meetsTarget: allActualValid && allTargetMet,
    details,
    improved,
    actual: allActualValid ? actual : null,
  }
}

/** 计算实测覆盖率相对 99.9/97/99.5/99.9 目标阈值的分维缺口与未覆盖项数 */
export function computeCoverageGapTelemetry(summaryTotal, target = TARGET_THRESHOLDS) {
  const actual = extractCoverageMetrics(summaryTotal)
  const counts = extractCoverageCounts(summaryTotal)
  if (!actual) return null

  return COVERAGE_DIMENSIONS.map((key) => {
    const targetPct = target[key]
    const actualPct = actual[key]
    const deltaPct = Number((actualPct - targetPct).toFixed(2))
    const rawCount = counts?.[key] ?? null
    let uncoveredTotal = null
    let uncoveredToTarget = null
    if (rawCount && rawCount.total > 0) {
      uncoveredTotal = Math.max(0, rawCount.total - rawCount.covered)
      const neededCovered = Math.ceil((targetPct * rawCount.total) / 100 - 1e-9)
      uncoveredToTarget = Math.max(0, neededCovered - rawCount.covered)
    }
    return {
      key,
      actual: actualPct,
      target: targetPct,
      deltaPct,
      uncoveredTotal,
      uncoveredToTarget,
    }
  })
}

function formatCoverageGapLine(telemetry) {
  const shortLabels = { statements: "S", branches: "B", functions: "F", lines: "L" }
  const parts = telemetry.map((item) => {
    const sign = item.deltaPct > 0 ? "+" : ""
    const itemHint = item.uncoveredToTarget !== null ? ` (need +${item.uncoveredToTarget})` : ""
    return `${shortLabels[item.key]}=${sign}${item.deltaPct}%${itemHint}`
  })
  return `[run-coverage] delta_to_target (vs ${TARGET_THRESHOLDS.statements}/${TARGET_THRESHOLDS.branches}/${TARGET_THRESHOLDS.functions}/${TARGET_THRESHOLDS.lines}): ${parts.join(", ")}`
}

/**
 * 解析命令行参数。
 */
export function parseRunCoverageArgs(argv = []) {
  let baselinePath = null
  let writeBaseline = false
  let fromSummaryPath = null
  let strictTarget = false
  let error = null

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--write-baseline") {
      writeBaseline = true
    } else if (arg === "--strict-target") {
      strictTarget = true
    } else if (arg === "--baseline") {
      const next = argv[i + 1]
      if (!next || next.startsWith("--")) {
        error = "参数 --baseline 缺少文件路径"
        break
      }
      baselinePath = next
      i += 1
    } else if (arg.startsWith("--baseline=")) {
      const val = arg.slice("--baseline=".length)
      if (!val) {
        error = "参数 --baseline= 缺少文件路径"
        break
      }
      baselinePath = val
    } else if (arg === "--from-summary") {
      const next = argv[i + 1]
      if (!next || next.startsWith("--")) {
        error = "参数 --from-summary 缺少文件路径"
        break
      }
      fromSummaryPath = next
      i += 1
    } else if (arg.startsWith("--from-summary=")) {
      const val = arg.slice("--from-summary=".length)
      if (!val) {
        error = "参数 --from-summary= 缺少文件路径"
        break
      }
      fromSummaryPath = val
    }
  }

  if (!error && strictTarget && writeBaseline) {
    error = "参数 --strict-target 与 --write-baseline 不能同时使用"
  }
  if (!error && fromSummaryPath && !writeBaseline && !baselinePath && !strictTarget) {
    error = "参数 --from-summary 需配合 --write-baseline、--baseline 或 --strict-target 使用"
  }

  if (writeBaseline && !baselinePath) {
    baselinePath = DEFAULT_BASELINE_REL_PATH
  }

  return { baselinePath, writeBaseline, fromSummaryPath, strictTarget, error }
}

/**
 * 从覆盖率汇总 JSON 写入基线文件；若旧基线已存在则严格校验只升不降，拒绝回退写入。
 */
export function writeCoverageBaseline({
  summaryPath,
  baselinePath,
  rootDir = ROOT,
  note = DEFAULT_BASELINE_NOTE,
}) {
  if (!existsSync(summaryPath)) {
    return {
      ok: false,
      details: [`缺少覆盖率汇总文件: ${summaryPath}`],
    }
  }

  let parsedSummary
  try {
    parsedSummary = JSON.parse(readFileSync(summaryPath, "utf8"))
  } catch (err) {
    return {
      ok: false,
      details: [`解析覆盖率汇总文件失败: ${err instanceof Error ? err.message : String(err)}`],
    }
  }

  const actualMetrics = extractCoverageMetrics(parsedSummary?.total)
  if (!actualMetrics) {
    return {
      ok: false,
      details: ["覆盖率汇总文件中缺少有效 total 四维指标"],
    }
  }

  if (existsSync(baselinePath)) {
    let existingBaseline
    try {
      existingBaseline = JSON.parse(readFileSync(baselinePath, "utf8"))
    } catch (err) {
      return {
        ok: false,
        details: [`解析已有覆盖率基线失败: ${err instanceof Error ? err.message : String(err)}`],
      }
    }
    const validation = validateCoverageRatchet(parsedSummary.total, existingBaseline)
    if (!validation.ok) {
      return {
        ok: false,
        details: validation.details,
      }
    }
  } else {
    const floorCheck = validateCoverageRatchet(parsedSummary.total, CONSENSUS_FLOOR_THRESHOLDS)
    if (!floorCheck.ok) {
      return {
        ok: false,
        details: floorCheck.details,
      }
    }
  }

  const counts = extractCoverageCounts(parsedSummary?.total)
  const payload = {
    version: 1,
    measuredOn: new Date().toISOString().slice(0, 10),
    statements: actualMetrics.statements,
    branches: actualMetrics.branches,
    functions: actualMetrics.functions,
    lines: actualMetrics.lines,
    ...(counts ? { counts } : {}),
    targetThresholds: { ...TARGET_THRESHOLDS },
    note,
  }

  mkdirSync(dirname(resolve(rootDir, baselinePath)), { recursive: true })
  writeFileSync(resolve(rootDir, baselinePath), `${JSON.stringify(payload, null, 2)}\n`, "utf8")
  return {
    ok: true,
    details: [],
    payload,
  }
}

function readBaselineStrict(baselineAbs) {
  if (!existsSync(baselineAbs)) {
    return {
      ok: false,
      error: `缺少覆盖率基线文件: ${baselineAbs}`,
    }
  }
  try {
    const parsed = JSON.parse(readFileSync(baselineAbs, "utf8"))
    if (!extractCoverageMetrics(parsed)) {
      return {
        ok: false,
        error: `覆盖率基线文件缺少有效四维指标: ${baselineAbs}`,
      }
    }
    return { ok: true, baseline: parsed }
  } catch (err) {
    return {
      ok: false,
      error: `解析覆盖率基线文件失败: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

function runVitestStep(argv, stepLabel, rootDir) {
  console.log(`[run-coverage] ${stepLabel}: npx ${argv.join(" ")}`)
  const result = spawnSync("npx", argv, {
    cwd: rootDir,
    stdio: "inherit",
    shell: process.platform === "win32",
  })
  if (result.error) {
    console.error(`[run-coverage] ${stepLabel} spawn error:`, result.error)
    return { ok: false, status: 1 }
  }
  return { ok: result.status === 0, status: result.status ?? 1 }
}

function readSummaryStrict(summaryAbs) {
  if (!existsSync(summaryAbs)) {
    return { ok: false, error: `缺少覆盖率汇总文件: ${summaryAbs}` }
  }
  try {
    return { ok: true, summary: JSON.parse(readFileSync(summaryAbs, "utf8")) }
  } catch (err) {
    return {
      ok: false,
      error: `解析覆盖率汇总文件失败: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

export function evaluateSummaryOutcome({ parsedSummary, loadedBaseline, strictTarget, mergeStatus = 0 }) {
  if (mergeStatus !== 0) {
    console.error(
      `[run-coverage] FAIL: merge 进程以非零状态码 ${mergeStatus} 异常退出（无条件 fail-closed，#203.4）`,
    )
    return mergeStatus
  }

  const ratchet = validateCoverageRatchet(
    parsedSummary?.total,
    loadedBaseline ?? CONSENSUS_FLOOR_THRESHOLDS,
  )
  if (!ratchet.ok) {
    for (const line of ratchet.details) console.error(`[run-coverage] FAIL: ${line}`)
    return 1
  }

  if (ratchet.meetsTarget) {
    console.log("[run-coverage] PASS: meets full target thresholds (99.9/97/99.5/99.9)")
    return 0
  }

  const telemetry = computeCoverageGapTelemetry(parsedSummary?.total)
  if (telemetry) {
    console.log(formatCoverageGapLine(telemetry))
  }

  if (strictTarget) {
    for (const item of telemetry ?? []) {
      if (item.actual < item.target) {
        const countInfo = item.uncoveredToTarget !== null ? `, need +${item.uncoveredToTarget}` : ""
        console.error(
          `[run-coverage] FAIL: 未达到严格目标阈值: ${item.key} = ${item.actual}% < 目标 ${item.target}% (delta_to_target=${item.deltaPct}%${countInfo})`,
        )
      }
    }
    return 1
  }

  const a = ratchet.actual
  console.warn(
    `[run-coverage] WARN: coverage below target thresholds (99.9/97/99.5/99.9), regression-guarded at baseline (S=${a.statements}%, B=${a.branches}%, F=${a.functions}%, L=${a.lines}%)`,
  )
  for (const tip of ratchet.improved) {
    console.log(`[run-coverage] INFO: ${tip}`)
  }
  return 0
}

export function main(argv = process.argv.slice(2), rootDir = ROOT) {
  const args = parseRunCoverageArgs(argv)
  if (args.error) {
    console.error(`[run-coverage] FAIL: ${args.error}`)
    return 1
  }

  const baselineAbs = args.baselinePath ? resolve(rootDir, args.baselinePath) : null
  const summaryAbs = resolve(rootDir, args.fromSummaryPath ?? SUMMARY_REL_PATH)

  if (args.writeBaseline && args.fromSummaryPath) {
    const writeRes = writeCoverageBaseline({
      summaryPath: summaryAbs,
      baselinePath: baselineAbs,
      rootDir,
    })
    if (!writeRes.ok) {
      for (const line of writeRes.details) console.error(`[run-coverage] FAIL: ${line}`)
      return 1
    }
    const p = writeRes.payload
    console.log(
      `[run-coverage] baseline written: S=${p.statements}% B=${p.branches}% F=${p.functions}% L=${p.lines}% -> ${baselineAbs}`,
    )
    return 0
  }

  let loadedBaseline = null
  if (baselineAbs && !args.writeBaseline) {
    const loaded = readBaselineStrict(baselineAbs)
    if (!loaded.ok) {
      console.error(`[run-coverage] FAIL: ${loaded.error}`)
      return 1
    }
    loadedBaseline = loaded.baseline
  }

  if (args.fromSummaryPath) {
    const loadedSummary = readSummaryStrict(summaryAbs)
    if (!loadedSummary.ok) {
      console.error(`[run-coverage] FAIL: ${loadedSummary.error}`)
      return 1
    }
    return evaluateSummaryOutcome({
      parsedSummary: loadedSummary.summary,
      loadedBaseline,
      strictTarget: args.strictTarget,
    })
  }

  const blobDir = join(rootDir, BLOB_DIR_REL)
  rmSync(blobDir, { recursive: true, force: true })

  const useCustomOutcomeEvaluator = Boolean(baselineAbs || args.writeBaseline || args.strictTarget)
  const steps = buildCoverageSteps({ zeroMergeThresholds: useCustomOutcomeEvaluator })
  const shardSteps = steps.slice(0, 3)
  const mergeStep = steps[3]

  for (let i = 0; i < shardSteps.length; i += 1) {
    const res = runVitestStep(shardSteps[i], `step ${i + 1}/${steps.length}`, rootDir)
    if (!res.ok) {
      // 分片步仅使用 --reporter=blob，失败时回放已落盘的 blob 报告以输出失败用例与堆栈
      if (existsSync(blobDir)) {
        runVitestStep(
          ["vitest", "--merge-reports", BLOB_DIR_REL, "--reporter=default"],
          `step ${i + 1}/${steps.length} failure-summary`,
          rootDir,
        )
      }
      return res.status
    }
  }

  const liveSummaryAbs = resolve(rootDir, SUMMARY_REL_PATH)
  rmSync(liveSummaryAbs, { force: true })

  const mergeRes = runVitestStep(mergeStep, `step ${steps.length}/${steps.length}`, rootDir)

  if (!baselineAbs && !args.writeBaseline && !args.strictTarget) {
    if (mergeRes.status === 0) {
      rmSync(blobDir, { recursive: true, force: true })
    }
    return mergeRes.status
  }

  if (args.writeBaseline) {
    if (mergeRes.status !== 0) {
      console.error(`[run-coverage] FAIL: 合并轮以状态码 ${mergeRes.status} 异常退出，拒绝写入基线`)
      return mergeRes.status
    }
    if (!existsSync(liveSummaryAbs)) {
      console.error(`[run-coverage] FAIL: 合并轮未生成覆盖率汇总文件 ${liveSummaryAbs}`)
      return 1
    }
    const writeRes = writeCoverageBaseline({
      summaryPath: liveSummaryAbs,
      baselinePath: baselineAbs,
      rootDir,
    })
    if (!writeRes.ok) {
      for (const line of writeRes.details) console.error(`[run-coverage] FAIL: ${line}`)
      return 1
    }
    rmSync(blobDir, { recursive: true, force: true })
    const p = writeRes.payload
    console.log(
      `[run-coverage] baseline written: S=${p.statements}% B=${p.branches}% F=${p.functions}% L=${p.lines}% -> ${baselineAbs}`,
    )
    return 0
  }

  const loadedSummary = readSummaryStrict(liveSummaryAbs)
  if (!loadedSummary.ok) {
    console.error(`[run-coverage] FAIL: ${loadedSummary.error}`)
    return mergeRes.status || 1
  }

  const exitCode = evaluateSummaryOutcome({
    parsedSummary: loadedSummary.summary,
    loadedBaseline,
    strictTarget: args.strictTarget,
    mergeStatus: mergeRes.status,
  })
  if (exitCode === 0) {
    rmSync(blobDir, { recursive: true, force: true })
  }
  return exitCode
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}
