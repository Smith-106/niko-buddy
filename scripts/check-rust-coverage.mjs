#!/usr/bin/env node
/**
 * check-rust-coverage.mjs — Rust cargo-llvm-cov 覆盖率防回退棘轮门禁（A-18）
 *
 * 解析 `cargo llvm-cov --json --summary-only` 产出的 JSON（`data[0].totals.{lines,functions,regions}`），
 * 校验只升不降防回退；当 baseline.bootstrap === true 时验证摘要 JSON 结构合法后放行并提示收紧。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
export const DEFAULT_RUST_SUMMARY_REL_PATH = "rust-coverage-summary.json"
export const DEFAULT_RUST_BASELINE_REL_PATH = "scripts/rust-coverage-baseline.json"
export const RUST_COVERAGE_DIMENSIONS = ["lines", "functions", "regions"]
const DEFAULT_BASELINE_NOTE = "cargo-llvm-cov --lib --tests 真实全仓基线（只升不降防回退棘轮）。"

function parseFloorPctArg(flagName, raw) {
  if (!raw || raw.startsWith("--")) {
    return { value: null, error: `参数 ${flagName} 缺少百分比数值` }
  }
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    return { value: null, error: `参数 ${flagName} 必须为 0 到 100 之间的有限数值: ${raw}` }
  }
  return { value: roundPct(num), error: null }
}

function roundPct(value) {
  return Number(value.toFixed(2))
}

function readValidPct(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
    return null
  }
  return roundPct(value)
}

/** 解析 CLI 参数 */
export function parseRustCoverageArgs(argv = []) {
  let summaryPath = DEFAULT_RUST_SUMMARY_REL_PATH
  let baselinePath = DEFAULT_RUST_BASELINE_REL_PATH
  let writeBaseline = false
  let failOnBootstrap = false
  const floors = { lines: null, functions: null, regions: null }
  let error = null

  const floorFlags = {
    "--min-lines": "lines",
    "--min-functions": "functions",
    "--min-regions": "regions",
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--write-baseline") {
      writeBaseline = true
    } else if (arg === "--fail-on-bootstrap") {
      failOnBootstrap = true
    } else if (arg === "--summary" || arg === "--baseline") {
      const next = argv[i + 1]
      if (!next || next.startsWith("--")) {
        error = `参数 ${arg} 缺少文件路径`
        break
      }
      if (arg === "--summary") summaryPath = next
      else baselinePath = next
      i += 1
    } else if (arg.startsWith("--summary=")) {
      const val = arg.slice("--summary=".length)
      if (!val) {
        error = "参数 --summary= 缺少文件路径"
        break
      }
      summaryPath = val
    } else if (arg.startsWith("--baseline=")) {
      const val = arg.slice("--baseline=".length)
      if (!val) {
        error = "参数 --baseline= 缺少文件路径"
        break
      }
      baselinePath = val
    } else if (arg in floorFlags) {
      const parsedFloor = parseFloorPctArg(arg, argv[i + 1])
      if (parsedFloor.error) {
        error = parsedFloor.error
        break
      }
      floors[floorFlags[arg]] = parsedFloor.value
      i += 1
    } else if (arg.startsWith("--min-lines=") || arg.startsWith("--min-functions=") || arg.startsWith("--min-regions=")) {
      const eqIdx = arg.indexOf("=")
      const flag = arg.slice(0, eqIdx)
      const val = arg.slice(eqIdx + 1)
      const parsedFloor = parseFloorPctArg(flag, val)
      if (parsedFloor.error) {
        error = parsedFloor.error
        break
      }
      floors[floorFlags[flag]] = parsedFloor.value
    } else {
      error = `未知参数: ${arg}`
      break
    }
  }

  return { summaryPath, baselinePath, writeBaseline, failOnBootstrap, floors, error }
}

/** 从 cargo-llvm-cov summary JSON 提取 lines/functions/regions 百分比 */
export function extractRustCoverageMetrics(summaryJson) {
  if (!summaryJson || typeof summaryJson !== "object" || !Array.isArray(summaryJson.data)) {
    return null
  }
  const totals = summaryJson.data[0]?.totals
  if (!totals || typeof totals !== "object") return null

  const metrics = {}
  for (const dim of RUST_COVERAGE_DIMENSIONS) {
    const entry = totals[dim]
    if (!entry || typeof entry !== "object") return null
    const { covered, count, percent } = entry
    if (typeof covered !== "number" || !Number.isFinite(covered) || covered < 0) return null
    if (typeof count !== "number" || !Number.isFinite(count) || count < 0 || covered > count) {
      return null
    }
    const pct = readValidPct(percent)
    if (pct === null) return null
    metrics[dim] = pct
  }
  return metrics
}

function extractRustCoverageCounts(summaryJson) {
  const totals = summaryJson?.data?.[0]?.totals
  if (!totals || typeof totals !== "object") return null
  const counts = {}
  for (const dim of RUST_COVERAGE_DIMENSIONS) {
    const entry = totals[dim]
    if (!entry || typeof entry.covered !== "number" || typeof entry.count !== "number") {
      return null
    }
    counts[dim] = { covered: entry.covered, count: entry.count }
  }
  return counts
}

/** 严格读取并校验 Rust 覆盖率基线 JSON（fail-closed） */
export function readRustBaselineStrict(baselineAbs) {
  if (!existsSync(baselineAbs)) {
    return { ok: false, error: `缺少 Rust 覆盖率基线文件: ${baselineAbs}` }
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(baselineAbs, "utf8"))
  } catch (err) {
    return {
      ok: false,
      error: `解析 Rust 覆盖率基线失败: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: `Rust 覆盖率基线格式无效: ${baselineAbs}` }
  }
  const bootstrap = parsed.bootstrap === true
  if (parsed.bootstrap !== undefined && typeof parsed.bootstrap !== "boolean") {
    return { ok: false, error: "Rust 覆盖率基线 bootstrap 字段必须为布尔值" }
  }
  for (const dim of RUST_COVERAGE_DIMENSIONS) {
    if (readValidPct(parsed[dim]) === null) {
      return { ok: false, error: `Rust 覆盖率基线缺少或无效维度: ${dim}` }
    }
  }
  return { ok: true, baseline: { ...parsed, bootstrap } }
}

function readRustSummaryStrict(summaryAbs) {
  if (!existsSync(summaryAbs)) {
    return { ok: false, error: `缺少 Rust 覆盖率汇总文件: ${summaryAbs}` }
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(summaryAbs, "utf8"))
  } catch (err) {
    return {
      ok: false,
      error: `解析 Rust 覆盖率汇总失败: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  const metrics = extractRustCoverageMetrics(parsed)
  if (!metrics) {
    return { ok: false, error: "Rust 覆盖率汇总缺少有效的 data[0].totals.{lines,functions,regions}" }
  }
  return { ok: true, metrics, summary: parsed }
}

/** 校验 Rust 覆盖率是否满足基线与最低下限（bootstrap 默认仅校验摘要完整性与下限，传入 failOnBootstrap 时拒绝放行） */
export function validateRustCoverageRatchet(summaryJson, baseline, options = {}) {
  const metrics = extractRustCoverageMetrics(summaryJson)
  if (!metrics) {
    return {
      ok: false,
      bootstrap: false,
      details: ["Rust 覆盖率汇总缺少有效的 data[0].totals.{lines,functions,regions}"],
      improved: [],
      actual: null,
    }
  }

  if (!baseline || typeof baseline !== "object") {
    return { ok: false, bootstrap: false, details: ["Rust 覆盖率基线对象无效"], improved: [], actual: metrics }
  }

  const floors = options?.floors && typeof options.floors === "object" ? options.floors : {}
  const failOnBootstrap = options?.failOnBootstrap === true
  const checkFloors = (targetDetails) => {
    for (const dim of RUST_COVERAGE_DIMENSIONS) {
      const floorPct = readValidPct(floors[dim])
      if (floorPct !== null && metrics[dim] < floorPct) {
        targetDetails.push(`Rust 覆盖率低于最低下限: ${dim} = ${metrics[dim]}% < 下限 ${floorPct}%`)
      }
    }
  }

  if (baseline.bootstrap === true) {
    const details = []
    if (failOnBootstrap) {
      details.push("Rust 覆盖率基线仍处于 bootstrap 状态：请先运行 --write-baseline 固化真实基线")
    }
    checkFloors(details)
    return {
      ok: details.length === 0,
      bootstrap: true,
      details,
      improved: RUST_COVERAGE_DIMENSIONS.filter((dim) => metrics[dim] > 0).map(
        (dim) => `bootstrap 测量值: ${dim} = ${metrics[dim]}%（可执行 --write-baseline 固化）`,
      ),
      actual: metrics,
    }
  }

  const details = []
  const improved = []
  for (const dim of RUST_COVERAGE_DIMENSIONS) {
    const basePct = readValidPct(baseline[dim])
    if (basePct === null) {
      details.push(`Rust 覆盖率基线缺少或无效维度: ${dim}`)
      continue
    }
    if (metrics[dim] < basePct) {
      details.push(`Rust 覆盖率回退: ${dim} = ${metrics[dim]}% < 基线 ${basePct}%（只升不降）`)
    } else if (metrics[dim] > basePct) {
      improved.push(`Rust 覆盖率提升: ${dim} = ${metrics[dim]}% > 基线 ${basePct}%（可执行 --write-baseline 收紧）`)
    }
  }
  checkFloors(details)

  return { ok: details.length === 0, bootstrap: false, details, improved, actual: metrics }
}

/** 从 cargo-llvm-cov JSON 写入或收紧基线（拒绝回退写入） */
export function writeRustCoverageBaseline({
  summaryPath,
  baselinePath,
  rootDir = ROOT,
  note = DEFAULT_BASELINE_NOTE,
}) {
  const summaryAbs = resolve(rootDir, summaryPath)
  const baselineAbs = resolve(rootDir, baselinePath)
  const loadedSummary = readRustSummaryStrict(summaryAbs)
  if (!loadedSummary.ok) return { ok: false, details: [loadedSummary.error] }

  if (existsSync(baselineAbs)) {
    const existing = readRustBaselineStrict(baselineAbs)
    if (!existing.ok) return { ok: false, details: [existing.error] }
    if (!existing.baseline.bootstrap) {
      const check = validateRustCoverageRatchet(loadedSummary.summary, existing.baseline)
      if (!check.ok) return { ok: false, details: check.details }
    }
  }

  const counts = extractRustCoverageCounts(loadedSummary.summary)
  const payload = {
    version: 1,
    bootstrap: false,
    measuredOn: new Date().toISOString().slice(0, 10),
    lines: loadedSummary.metrics.lines,
    functions: loadedSummary.metrics.functions,
    regions: loadedSummary.metrics.regions,
    ...(counts ? { counts } : {}),
    note,
  }

  mkdirSync(dirname(baselineAbs), { recursive: true })
  writeFileSync(baselineAbs, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
  return { ok: true, payload }
}

/** CLI 主入口 */
export function main(argv = process.argv.slice(2), rootDir = ROOT) {
  const args = parseRustCoverageArgs(argv)
  if (args.error) {
    console.error(`[check-rust-coverage] FAIL: ${args.error}`)
    return 1
  }

  if (args.writeBaseline) {
    const writeRes = writeRustCoverageBaseline({
      summaryPath: args.summaryPath,
      baselinePath: args.baselinePath,
      rootDir,
    })
    if (!writeRes.ok) {
      for (const line of writeRes.details) console.error(`[check-rust-coverage] FAIL: ${line}`)
      return 1
    }
    const p = writeRes.payload
    console.log(
      `[check-rust-coverage] baseline written: L=${p.lines}% F=${p.functions}% R=${p.regions}% -> ${resolve(rootDir, args.baselinePath)}`,
    )
    return 0
  }

  const summaryRes = readRustSummaryStrict(resolve(rootDir, args.summaryPath))
  if (!summaryRes.ok) {
    console.error(`[check-rust-coverage] FAIL: ${summaryRes.error}`)
    return 1
  }

  const baseRes = readRustBaselineStrict(resolve(rootDir, args.baselinePath))
  if (!baseRes.ok) {
    console.error(`[check-rust-coverage] FAIL: ${baseRes.error}`)
    return 1
  }

  const check = validateRustCoverageRatchet(summaryRes.summary, baseRes.baseline, {
    failOnBootstrap: args.failOnBootstrap,
    floors: args.floors,
  })
  if (!check.ok) {
    for (const line of check.details) console.error(`[check-rust-coverage] FAIL: ${line}`)
    return 1
  }

  const a = check.actual
  if (check.bootstrap) {
    console.log(
      `[check-rust-coverage] INFO: bootstrap baseline active (L=${a.lines}%, F=${a.functions}%, R=${a.regions}%); run --write-baseline after first CI run`,
    )
    return 0
  }

  console.log(`[check-rust-coverage] PASS: L=${a.lines}% F=${a.functions}% R=${a.regions}%`)
  for (const tip of check.improved) console.log(`[check-rust-coverage] INFO: ${tip}`)
  return 0
}

const isDirectExecution = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isDirectExecution) process.exit(main(process.argv.slice(2)))
