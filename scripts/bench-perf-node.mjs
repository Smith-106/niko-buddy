#!/usr/bin/env node
/**
 * bench-perf-node.mjs — R5-A06 Node 侧非 mock 性能回归门控（P95 延迟 + 堆内存增量）。
 *
 * 基准全部驱动真实离线数据与生产纯函数（禁止 Vitest mock）：
 *   1. canon_pool_and_seed_60_obl: 真实 cases.jsonl (976 chunks) + 60 条 OBL（raw / PRF / Channel-A）
 *   2. kb_routing_and_craft_rules: 真实 kb-routing-view.generated.json + 110 查询 + T28 craft 规则检索
 *   3. seed_corpus_separability_calibration: 真实 anti-ai-seeds.generated.json (60 样本) 体裁可分性校准
 *   4. cjk_bm25_scale_2000_docs: 2000 篇确定性中英混合正文文档 rankByBm25 + rankScopedCanonDocsWithPrf 压测
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { registerHooks } from "node:module"
import { fileURLToPath } from "node:url"

function isDirectCliInvocation() {
  if (typeof process.argv[1] !== "string" || process.argv[1].length === 0) return false
  const entryPath = resolve(process.argv[1])
  const selfPath = resolve(fileURLToPath(import.meta.url))
  return process.platform === "win32" ? entryPath.toLowerCase() === selfPath.toLowerCase() : entryPath === selfPath
}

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

const { rankByBm25, rankScopedCanonDocsWithPrf } = await import("../src/lib/novel/context/bm25-ranking.ts")
const { measureSeedBundleGenreSeparability, retrieveCraftRules } = await import("../src/lib/novel/canon/canon-scope-policy.ts")
const { retrieveKbReferences } = await import("../src/lib/novel/canon/kb-routing-pure.ts")
const { loadGovSeedSet } = await import("../src/test-helpers/eval/eval-gate.ts")
const { buildCanonPool, computeObligationCoverage, DEFAULT_EVAL_TOP_K } = await import("./eval-gov-metrics.mjs")

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const NIKO_BUDDY_ROOT = resolve(SCRIPT_DIR, "..")
const DEFAULT_BASELINE_PATH = join(SCRIPT_DIR, "perf-gate-baseline.json")
const DEFAULT_REPORT_PATH = join(NIKO_BUDDY_ROOT, ".tmp", "perf", "node-perf-report.json")
const DEFAULT_CASES_PATH = join(NIKO_BUDDY_ROOT, "eval-harness", "novel-eval", "fixtures", "cases.jsonl")
const DEFAULT_SEED_PATH = join(NIKO_BUDDY_ROOT, "docs", "p0", "gov-seed", "gov-seed-v1.jsonl")
const DEFAULT_KB_VIEW_PATH = join(NIKO_BUDDY_ROOT, "src", "lib", "novel", "kb", "kb-routing-view.generated.json")
const DEFAULT_SEED_CORPUS_PATH = join(NIKO_BUDDY_ROOT, "src", "lib", "novel", "anti-ai-seeds.generated.json")

const DEFAULT_FLOORS_MS = {
  canon_pool_and_seed_60_obl: 500,
  kb_routing_and_craft_rules: 60,
  seed_corpus_separability_calibration: 40,
  cjk_bm25_scale_2000_docs: 400,
}

export function parsePerfArgs(argv) {
  const envMult = Number(process.env.PERF_GATE_MULTIPLIER ?? "1")
  const args = {
    baseline: DEFAULT_BASELINE_PATH,
    report: DEFAULT_REPORT_PATH,
    iterations: 5,
    warmup: 1,
    multiplier: Number.isFinite(envMult) && envMult > 0 ? envMult : 1,
    updateBaseline: false,
    help: false,
    badArg: false,
  }
  const readVal = (i, flag) => {
    const val = argv[i + 1]
    if (typeof val !== "string" || val.length === 0) {
      process.stderr.write(`[bench-perf-node] missing value for ${flag}\n`)
      args.help = true
      args.badArg = true
      return null
    }
    return val
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === "--help" || a === "-h") args.help = true
    else if (a === "--baseline") {
      const v = readVal(i, a)
      if (v !== null) { args.baseline = resolve(process.cwd(), v); i += 1 }
    } else if (a === "--report") {
      const v = readVal(i, a)
      if (v !== null) { args.report = resolve(process.cwd(), v); i += 1 }
    } else if (a === "--iterations") {
      const v = Number(readVal(i, a))
      if (!Number.isInteger(v) || v < 1 || v > 50) {
        args.help = true
        args.badArg = true
      } else {
        args.iterations = v
      }
      i += 1
    } else if (a === "--multiplier") {
      const v = Number(readVal(i, a))
      if (!Number.isFinite(v) || v <= 0) {
        args.help = true
        args.badArg = true
      } else {
        args.multiplier = v
      }
      i += 1
    } else if (a === "--update-baseline") {
      args.updateBaseline = true
    } else {
      process.stderr.write(`[bench-perf-node] unknown arg: ${a}\n`)
      args.help = true
      args.badArg = true
    }
  }
  return args
}

export function percentile(samples, q) {
  if (!Array.isArray(samples) || samples.length === 0) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))
  return Number(sorted[idx].toFixed(3))
}

function measureSeries(name, fn, iterations, warmup) {
  for (let w = 0; w < warmup; w += 1) fn()
  if (typeof globalThis.gc === "function") globalThis.gc()
  const heapBefore = process.memoryUsage().heapUsed
  const durations = []
  let lastMeta = {}
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now()
    lastMeta = fn() ?? {}
    durations.push(performance.now() - t0)
  }
  if (typeof globalThis.gc === "function") globalThis.gc()
  const heapAfter = process.memoryUsage().heapUsed
  const sum = durations.reduce((acc, v) => acc + v, 0)
  return {
    name,
    iterations,
    warmup,
    minMs: Number(Math.min(...durations).toFixed(3)),
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    maxMs: Number(Math.max(...durations).toFixed(3)),
    meanMs: Number((sum / durations.length).toFixed(3)),
    heapDeltaMb: Number(((heapAfter - heapBefore) / (1024 * 1024)).toFixed(3)),
    meta: lastMeta,
  }
}

function buildDeterministicScaleDocs(count) {
  const topics = [
    "白砚在暗室核对账本数字与投票名单记录",
    "苏未晞查看净土计划终止后的候选人撤离通告",
    "李昭然追查助学金四万八千元汇款流水线索",
    "戒指内侧刻着细小划痕与白鹭留下的暗记",
    "古城夜雪之中镇北军传信密函藏于玉佩夹层",
    "外门弟子演武场测灵石裂开细缝渗出寒水",
    "深夜糖水铺旁旧戏院门前法律和解文书疑点",
    "空屋四面墙体与地板方格按每平方米严密划分",
  ]
  const docs = []
  for (let i = 0; i < count; i += 1) {
    const chapter = (i % 40) + 1
    const base = topics[i % topics.length]
    const project = i % 5 === 0 ? "十日终焉" : "8人"
    docs.push({
      id: `scale-doc-${i}`,
      subject: `chapter-${project}-${chapter}`,
      tier: i % 11 === 0 ? "protected" : "normal",
      text: `第${chapter}章（case-${i} rrf-token-${i % 37}）${base}，线索编号K${i % 97}，参与核查与时序回放。`,
    })
  }
  return docs
}

export function evaluatePerfBenchAgainstBaseline(results, baseline, multiplier = 1) {
  const failures = []
  const comparisons = []
  const targets = baseline?.benchmarks ?? {}
  for (const res of results) {
    const entry = targets[res.name]
    if (!entry || typeof entry.maxP95Ms !== "number" || !Number.isFinite(entry.maxP95Ms) || entry.maxP95Ms <= 0) {
      failures.push(`missing-baseline-threshold:${res.name}`)
      continue
    }
    if (
      typeof entry.maxHeapDeltaMb !== "number" ||
      !Number.isFinite(entry.maxHeapDeltaMb) ||
      entry.maxHeapDeltaMb <= 0
    ) {
      failures.push(`missing-heap-baseline-threshold:${res.name}`)
      continue
    }
    const effectiveLimit = Number((entry.maxP95Ms * multiplier).toFixed(3))
    const effectiveHeapLimit = Number((entry.maxHeapDeltaMb * multiplier).toFixed(3))
    const p95Ok = typeof res.p95Ms === "number" && Number.isFinite(res.p95Ms) && res.p95Ms <= effectiveLimit
    const heapOk =
      typeof res.heapDeltaMb === "number" && Number.isFinite(res.heapDeltaMb) && res.heapDeltaMb <= effectiveHeapLimit
    const ok = p95Ok && heapOk
    comparisons.push({
      name: res.name,
      p95Ms: res.p95Ms,
      maxP95Ms: effectiveLimit,
      heapDeltaMb: res.heapDeltaMb,
      maxHeapDeltaMb: effectiveHeapLimit,
      ok,
    })
    if (!p95Ok) {
      failures.push(`${res.name}: p95=${res.p95Ms}ms > maxP95Ms=${effectiveLimit}ms`)
    }
    if (!heapOk) {
      failures.push(`${res.name}: heapDelta=${res.heapDeltaMb}MB > maxHeapDeltaMb=${effectiveHeapLimit}MB`)
    }
  }
  return { ok: failures.length === 0, failures, comparisons }
}

export function runNodePerfBench(argv = []) {
  const args = parsePerfArgs(argv)
  if (args.help) {
    process.stdout.write(
      "Usage: node scripts/bench-perf-node.mjs [--baseline <path>] [--report <path>] [--iterations <n>] [--multiplier <x>] [--update-baseline]\n",
    )
    return { exitCode: args.badArg ? 2 : 0 }
  }

  const casesLines = readFileSync(DEFAULT_CASES_PATH, "utf8").split(/\r?\n/)
  const seedLines = readFileSync(DEFAULT_SEED_PATH, "utf8").split(/\r?\n/)
  const seedSet = loadGovSeedSet(seedLines)
  const oblCases = seedSet.cases.filter((c) => c.category === "obligation_recall")
  const kbView = JSON.parse(readFileSync(DEFAULT_KB_VIEW_PATH, "utf8"))
  const rawCorpus = JSON.parse(readFileSync(DEFAULT_SEED_CORPUS_PATH, "utf8"))
  const corpusSamples = Array.isArray(rawCorpus?.samples) ? rawCorpus.samples : []
  const scaleDocs = buildDeterministicScaleDocs(2000)
  const scaleQueries = [
    "第3章 白砚 账本 投票名单",
    "第6章 净土计划 终止 候选人撤离",
    "第2章 助学金 四万八 汇款",
    "第4章 戒指内侧 白鹭 暗记",
    "古城夜雪 玉佩 镇北军",
    "case-17 rrf-token-17 K17 线索",
  ]

  const results = [
    measureSeries(
      "canon_pool_and_seed_60_obl",
      () => {
        const pool = buildCanonPool(casesLines)
        let rawCovered = 0
        let chACovered = 0
        let prfCovered = 0
        for (const c of oblCases) {
          if (computeObligationCoverage(c, pool, { k: DEFAULT_EVAL_TOP_K, scopedChannelA: false }).covered === true) {
            rawCovered += 1
          }
          if (computeObligationCoverage(c, pool, { k: DEFAULT_EVAL_TOP_K, scopedChannelA: true, hardInjectProtected: true }).covered === true) {
            chACovered += 1
          }
          if (computeObligationCoverage(c, pool, { k: DEFAULT_EVAL_TOP_K, scopedChannelA: true, usePrf: true }).covered === true) {
            prfCovered += 1
          }
        }
        if (oblCases.length !== 60 || rawCovered < 34 || chACovered < 59) {
          throw new Error(
            `canon_pool_and_seed_60_obl sanity failed: cases=${oblCases.length}, rawCovered=${rawCovered}, chACovered=${chACovered}`,
          )
        }
        return { oblCount: oblCases.length, rawCovered, chACovered, prfCovered, poolSize: pool.byId.size }
      },
      args.iterations,
      args.warmup,
    ),
    measureSeries(
      "kb_routing_and_craft_rules",
      () => {
        let totalRefs = 0
        let craftHits = 0
        for (const c of seedSet.cases) {
          const routed = retrieveKbReferences(kbView, { query: c.query, intent: c.intent })
          totalRefs += routed.kbReferences.length
          if (c.caseId.includes("CRAFT")) {
            craftHits += retrieveCraftRules(c.query, { limit: DEFAULT_EVAL_TOP_K }).length
          }
        }
        if (totalRefs === 0 || craftHits < 4) {
          throw new Error(`kb_routing_and_craft_rules sanity failed: totalRefs=${totalRefs}, craftHits=${craftHits}`)
        }
        return { queries: seedSet.cases.length, totalRefs, craftHits }
      },
      args.iterations,
      args.warmup,
    ),
    measureSeries(
      "seed_corpus_separability_calibration",
      () => {
        const cal = measureSeedBundleGenreSeparability(corpusSamples)
        if (!cal.available || typeof cal.score !== "number" || cal.score < 0.8) {
          throw new Error(`seed_corpus_separability_calibration sanity failed: score=${String(cal.score)}`)
        }
        return {
          humanSamples: cal.humanSampleCount,
          aiSamples: cal.aiSampleCount,
          score: cal.score,
          ratio: cal.separabilityRatio,
        }
      },
      args.iterations,
      args.warmup,
    ),
    measureSeries(
      "cjk_bm25_scale_2000_docs",
      () => {
        let hitTotal = 0
        for (const q of scaleQueries) {
          const r1 = rankByBm25(q, scaleDocs)
          const r2 = rankScopedCanonDocsWithPrf(q, scaleDocs, { project: "8人", scopeIsolation: true, chapterPrioritization: true })
          if ((r1[0]?.score ?? 0) > 0) hitTotal += 1
          if ((r2[0]?.score ?? 0) > 0) hitTotal += 1
        }
        if (hitTotal < scaleQueries.length) {
          throw new Error(`cjk_bm25_scale_2000_docs sanity failed: hitTotal=${hitTotal}`)
        }
        return { docCount: scaleDocs.length, queries: scaleQueries.length, hitTotal }
      },
      args.iterations,
      args.warmup,
    ),
  ]

  if (args.updateBaseline) {
    const existing = existsSync(args.baseline) ? JSON.parse(readFileSync(args.baseline, "utf8")) : {}
    const nextBenchmarks = { ...(existing.benchmarks ?? {}) }
    for (const r of results) {
      const floor = DEFAULT_FLOORS_MS[r.name] ?? 200
      // Avoid double-multiplying baseline margin with PERF_GATE_MULTIPLIER (#203.10):
      // baseline already encodes 2.5x runner headroom; checks.yml runs at multiplier=1.
      nextBenchmarks[r.name] = {
        maxP95Ms: Number(Math.max(2.5 * r.p95Ms, floor).toFixed(2)),
        lastMeasuredP95Ms: r.p95Ms,
        maxHeapDeltaMb: Number(Math.max(48, Math.abs(r.heapDeltaMb) * 2.5).toFixed(2)),
      }
    }
    const updated = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString().slice(0, 10),
      note: "R5-A06 non-mock performance gate baseline (max(2.5 * measuredP95, floorMs); single headroom layer without env double-multiplication)",
      benchmarks: nextBenchmarks,
      rustBenchmarks: existing.rustBenchmarks ?? {},
    }
    mkdirSync(dirname(args.baseline), { recursive: true })
    writeFileSync(args.baseline, JSON.stringify(updated, null, 2) + "\n", "utf8")
  }

  if (!existsSync(args.baseline)) {
    process.stderr.write(`[bench-perf-node] FAIL: missing baseline file: ${args.baseline}\n`)
    return { exitCode: 1, results }
  }

  const baseline = JSON.parse(readFileSync(args.baseline, "utf8"))
  const evaluation = evaluatePerfBenchAgainstBaseline(results, baseline, args.multiplier)

  mkdirSync(dirname(args.report), { recursive: true })
  writeFileSync(
    args.report,
    JSON.stringify(
      {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        multiplier: args.multiplier,
        ok: evaluation.ok,
        failures: evaluation.failures,
        results,
        comparisons: evaluation.comparisons,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  )

  for (const r of results) {
    const cmp = evaluation.comparisons.find((c) => c.name === r.name)
    const limitTxt = cmp
      ? `limit=${cmp.maxP95Ms}ms heapLimit=${cmp.maxHeapDeltaMb}MB (${cmp.ok ? "PASS" : "FAIL"})`
      : "NO_BASELINE"
    process.stdout.write(
      `[bench-perf-node] ${r.name}: p50=${r.p50Ms}ms p95=${r.p95Ms}ms max=${r.maxMs}ms heapDelta=${r.heapDeltaMb}MB ${limitTxt}\n`,
    )
  }

  if (!evaluation.ok) {
    process.stderr.write(`[bench-perf-node] FAIL: ${evaluation.failures.join("; ")}\n`)
    return { exitCode: 1, results, evaluation, reportPath: args.report }
  }
  return { exitCode: 0, results, evaluation, reportPath: args.report }
}

if (isDirectCliInvocation()) {
  const { exitCode } = runNodePerfBench(process.argv.slice(2))
  process.exit(exitCode)
}
