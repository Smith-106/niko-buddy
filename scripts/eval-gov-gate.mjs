#!/usr/bin/env node
/**
 * eval-gov-gate.mjs — G-1 评测种子三重判据离线 gate driver（P1-IMP-11，route_ref P1-M2）。
 *
 * 管线（照 offline-replay.js / eval-baseline.mjs 的 EXIT 纪律）:
 *   读种子 jsonl → loadGovSeedSet → 逐例驱动 retrieveDualTrack →
 *   computeTripleCriteria → evaluateRetrievalGate → renderEvalGateReport → 写报告
 *
 * EXIT 语义（E-06 共识 C-7 / V5：区分「未就绪」与「失败」，不伪造就绪）:
 *   - status != "ready"（种子缺失/不足，110 底线未达）→ 报告标 BLOCKED + **exit 0**
 *     （未就绪是可预期的冷启动态，不是评测失败；不 exit 1）
 *   - status = "ready" 且判据 FAIL → exit 1（评测失败）
 *   - status = "ready" 且 PASS → exit 0
 *   - 用法/IO/schema 损坏错误 → exit 2（fail-fast；种子 schema 违反属 RECOVERABLE，
 *     与 loadGovSeedSet 抛错口径一致）
 *
 * 影子双臂采集（三 flag 开/关对照；仅采集，不翻转任何默认值）:
 *   三 flag = dualKbRoutingEnabled / hardInjectEnabled / usefulnessRerankEnabled（wiki-store 六 flag 中
 *   awaiting-eval-evidence 三者）。单次 retrieveDualTrack 无法在进程内切换 store flag
 *   （useWikiStore 为 Tauri 应用态，纯 node 环境不可用，运行时自检到 → 该臂记
 *   metric-unavailable，不伪造）。主评测指标在纯 node 下通过 scripts/eval-gov-metrics.mjs
 *   （bm25-ranking.ts + kb-routing-pure.ts）计算 obligationCoverage 与 canonViolationRate
 *   （默认启用 scoped-channel-a，`--raw` 切换纯 BM25 基线）；atmosphereScore 默认使用
 *   calibrated-seed-corpus-separability 确定性校准。
 *
 * import 策略（PAT-G2 纪律，与 eval-baseline.mjs 同款）:
 *   - eval-gate.ts 仅依赖 zod + offline-replay-config.ts（零相对 @/ 依赖），Node ≥23.6
 *     原生 type-stripping + registerHooks 扩展名补全直引——零镜像，与 TS 侧同源零漂移。
 *   - search-adapter.ts 依赖 @/ alias 与 useWikiStore（Tauri 应用态），纯 node 不可 import
 *     → 探测失败显式记 adapter 不可用，绝不静默降级为合成数据。
 *
 * 用法:
 *   npm run eval:gov                     # 默认读 docs/p0/gov-seed/gov-seed-v1.jsonl
 *   node scripts/eval-gov-gate.mjs --seed <path>     # 指定种子文件
 *   node scripts/eval-gov-gate.mjs --report-dir <d>  # 报告落盘目录（默认 .tmp/eval-gov）
 *   node scripts/eval-gov-gate.mjs --help
 */
import { readFileSync, existsSync, mkdirSync, writeFileSync, readdirSync } from "node:fs"
import { join, resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { registerHooks } from "node:module"

function isDirectCliInvocation() {
  if (typeof process.argv[1] !== "string" || process.argv[1].length === 0) return false
  const entryPath = resolve(process.argv[1])
  const selfPath = resolve(fileURLToPath(import.meta.url))
  return process.platform === "win32" ? entryPath.toLowerCase() === selfPath.toLowerCase() : entryPath === selfPath
}

// Node ≥23.6 原生 TS type-stripping；仅直接 CLI 执行时注册 resolve hook（避免在 Vitest 导入时干扰其内部解析）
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

// eval-gate.ts 零 @/ 相对依赖（zod + offline-replay-config 仅常量/纯函数）→ 直引同源
const { loadGovSeedSet, computeTripleCriteria, evaluateRetrievalGate, renderEvalGateReport, GOV_TRAPS } =
  await import("../src/test-helpers/eval/eval-gate.ts")
const { measureSeedBundleGenreSeparability } = await import("../src/lib/novel/canon/canon-scope-policy.ts")
const {
  buildCanonPool,
  computeObligationCoverage,
  computeCanonViolation,
  hasZeroBigramOverlapWithQuery,
  DEFAULT_EVAL_TOP_K,
} = await import("./eval-gov-metrics.mjs")

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const NIKO_BUDDY_ROOT = resolve(SCRIPT_DIR, "..")
const DEFAULT_SEED = join(NIKO_BUDDY_ROOT, "docs", "p0", "gov-seed", "gov-seed-v1.jsonl")
const DEFAULT_CASES = join(NIKO_BUDDY_ROOT, "eval-harness", "novel-eval", "fixtures", "cases.jsonl")
const DEFAULT_KB_VIEW = join(NIKO_BUDDY_ROOT, "src", "lib", "novel", "kb", "kb-routing-view.generated.json")
const DEFAULT_POV_SNAPSHOTS = join(NIKO_BUDDY_ROOT, "docs", "p0", "gov-seed", "pov-visibility-snapshots.json")
const DEFAULT_SEED_CORPUS = join(NIKO_BUDDY_ROOT, "src", "lib", "novel", "anti-ai-seeds.generated.json")
const DEFAULT_REPORT_DIR = join(NIKO_BUDDY_ROOT, ".tmp", "eval-gov")
const DEFAULT_BASELINE = join(NIKO_BUDDY_ROOT, "docs", "p0", "gov-seed", "eval-gov-baseline.json")
const BASELINE_EPSILON = 1e-9
const MAX_REPORT_FAIL_RANKS = 20

/** 影子双臂三 flag（wiki-store 六 flag 中 awaiting-eval-evidence 三者；仅对照采集，不翻转）。 */
const SHADOW_FLAGS = ["dualKbRoutingEnabled", "hardInjectEnabled", "usefulnessRerankEnabled"]

const ACCEPTANCE_NOTE =
  "本报告不含 MRR/NDCG 验收语义（GOV-EVAL-05 / SA-06）：检索精度验收仅三重判据。"

function usage() {
  return `eval-gov-gate.mjs — G-1 种子三重判据离线 gate（P1-IMP-11）

用法:
  npm run eval:gov                              读默认种子 docs/p0/gov-seed/gov-seed-v1.jsonl
  node scripts/eval-gov-gate.mjs --seed <path>   指定种子 jsonl
  node scripts/eval-gov-gate.mjs --cases <path>  指定 canon 语料 cases.jsonl
  node scripts/eval-gov-gate.mjs --kb-view <path> 指定 KB routing view json（默认 kb-routing-view.generated.json）
  node scripts/eval-gov-gate.mjs --pov-snapshots <path> 指定 POV 认知遮蔽与终止快照基线 JSON
  node scripts/eval-gov-gate.mjs --seed-corpus <path>   指定离线体裁可分性校准语料 JSON
  node scripts/eval-gov-gate.mjs --report-dir <d> 报告目录（默认 .tmp/eval-gov）
  node scripts/eval-gov-gate.mjs --shadow-input <dir> 影子期双臂 JSONL 目录（有数据填实测 arms；无则维持 pending）
  node scripts/eval-gov-gate.mjs --raw           退回纯 BM25 raw 口径（不做 Channel-A 作用域隔离与章节优先）
  node scripts/eval-gov-gate.mjs --baseline <path> 检索回归基线 JSON（仅在显式提供合法基线且指标未退化时允许放行已知缺口；无基线或指标退化时 --verify-adapter 始终 fail-closed）
  node scripts/eval-gov-gate.mjs --update-baseline 若指标未变差则更新基线 JSON，否则拒绝并 exit 1
  node scripts/eval-gov-gate.mjs --allow-uncalibrated-atmosphere 仅缺失 atmosphereScore 的 BLOCKED 允许 exit 0
  node scripts/eval-gov-gate.mjs --verify-adapter 严格校验检索适配层与判定契约
  node scripts/eval-gov-gate.mjs --help

EXIT: 0 = PASS、非严格冷启动 BLOCKED 或基线/flag 显式放行；1 = 判据 FAIL、--verify-adapter 失败或基线回退；2 = 用法/IO/schema 错误`
}

export function parseArgs(argv) {
  const args = {
    seed: DEFAULT_SEED,
    cases: DEFAULT_CASES,
    kbView: DEFAULT_KB_VIEW,
    povSnapshots: DEFAULT_POV_SNAPSHOTS,
    seedCorpus: DEFAULT_SEED_CORPUS,
    reportDir: DEFAULT_REPORT_DIR,
    shadowInput: undefined,
    raw: false,
    baseline: undefined,
    updateBaseline: false,
    allowUncalibratedAtmosphere: false,
    verifyAdapter: false,
    help: false,
    badArg: false,
  }
  const nextVal = (i, flag) => {
    const val = argv[i + 1]
    if (typeof val !== "string" || val.length === 0) {
      process.stderr.write(`[eval-gov-gate] missing value for ${flag}\n`)
      args.help = true
      args.badArg = true
      return null
    }
    return val
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--help" || a === "-h") args.help = true
    else if (a === "--seed") {
      const v = nextVal(i, a)
      if (v !== null) { args.seed = resolve(process.cwd(), v); i += 1 }
    } else if (a === "--cases") {
      const v = nextVal(i, a)
      if (v !== null) { args.cases = resolve(process.cwd(), v); i += 1 }
    } else if (a === "--kb-view") {
      const v = nextVal(i, a)
      if (v !== null) { args.kbView = resolve(process.cwd(), v); i += 1 }
    } else if (a === "--pov-snapshots") {
      const v = nextVal(i, a)
      if (v !== null) { args.povSnapshots = resolve(process.cwd(), v); i += 1 }
    } else if (a === "--seed-corpus") {
      const v = nextVal(i, a)
      if (v !== null) { args.seedCorpus = resolve(process.cwd(), v); i += 1 }
    } else if (a === "--report-dir") {
      const v = nextVal(i, a)
      if (v !== null) { args.reportDir = resolve(process.cwd(), v); i += 1 }
    } else if (a === "--shadow-input") {
      const v = nextVal(i, a)
      if (v !== null) { args.shadowInput = resolve(process.cwd(), v); i += 1 }
    } else if (a === "--raw") {
      args.raw = true
    } else if (a === "--baseline") {
      const v = nextVal(i, a)
      if (v !== null) { args.baseline = resolve(process.cwd(), v); i += 1 }
    } else if (a === "--update-baseline") args.updateBaseline = true
    else if (a === "--allow-uncalibrated-atmosphere") args.allowUncalibratedAtmosphere = true
    else if (a === "--verify-adapter") args.verifyAdapter = true
    else {
      process.stderr.write(`[eval-gov-gate] unknown arg: ${a}\n`)
      args.help = true
      args.badArg = true
    }
  }
  return args
}

/** 读种子 jsonl（原行透传 loadGovSeedSet；解析失败抛错 → exit 2，schema 违反属种子损坏）。 */
function readSeedLines(path) {
  if (!existsSync(path)) {
    process.stderr.write(`[eval-gov-gate] 种子文件缺失: ${path}\n`)
    process.exit(2)
  }
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "")
}


/**
 * loadShadowArms(dir) — R5 影子期双臂 JSONL 消费。
 * 读 .novel/telemetry/kb-shadow/dual-arm-*.jsonl（或任意目录下同构文件），按 caseId×arm
 * 归组；每组聚合：coverage = 非 null obligationCoverage 均值、retrievalError 计数。
 * 状态机：无目录/无文件 → "none"（维持 pending）；有文件但无双臂配对 → "insufficient"（不伪称）；
 * 达标 → "collected"（judgment arms 填实测）。绝不「缺数据即通过」（E-06 C-7）。
 */
function loadShadowArms(dir) {
  const empty = { state: "none", totalLines: 0, missing: 0, reason: "", perArm: { baseline: [], experiment: [] }, agg: { baseline: { coverage: null, retrievalError: 0 }, experiment: { coverage: null, retrievalError: 0 } } }
  if (!dir) return empty
  let files = []
  try {
    files = readdirSync(dir).filter((f) => f.startsWith("dual-arm-") && f.endsWith(".jsonl"))
  } catch {
    return empty // 目录不存在 → none，维持 pending
  }
  if (files.length === 0) return { ...empty, reason: "no dual-arm files" }
  const lines = []
  let malformed = 0
  for (const f of files) {
    const raw = readFileSync(join(dir, f), "utf8").split(/[\r\n]+/).filter((l) => l.trim() !== "")
    for (const l of raw) {
      try {
        const o = JSON.parse(l)
        if (o.arm !== "baseline" && o.arm !== "experiment") { malformed += 1; continue }
        lines.push(o)
      } catch { malformed += 1 }
    }
  }
  const perArm = { baseline: [], experiment: [] }
  for (const o of lines) perArm[o.arm].push(o)
  if (perArm.baseline.length === 0 || perArm.experiment.length === 0) {
    return { ...empty, state: "insufficient", reason: `baseline=${perArm.baseline.length} experiment=${perArm.experiment.length}`, totalLines: lines.length, malformed }
  }
  const aggOf = (arm) => {
    const rows = perArm[arm]
    const covs = rows.filter((r) => typeof r.obligationCoverage === "number")
    return {
      coverage: covs.length > 0 ? covs.reduce((a, b) => a + b.obligationCoverage, 0) / covs.length : null,
      retrievalError: rows.filter((r) => r.status === "retrieval_error").length,
    }
  }
  return {
    state: "collected",
    totalLines: lines.length,
    missing: malformed,
    perArm,
    agg: { baseline: aggOf("baseline"), experiment: aggOf("experiment") },
  }
}

/**
 * 检索适配层探测（纯 Node Channel-B 纯函数链路）：
 * - 通过 `readFileSync` + `JSON.parse` 加载 `kb-routing-view.generated.json`（禁止裸 JSON import，避免 Node v24 ERR_IMPORT_ATTRIBUTE_MISSING）
 * - 导入零副作用纯函数叶子模块 `kb-routing-pure.ts`，在纯 Node 环境下真实驱动 110 条种子检索；
 * - 加载或解析失败时返回 `available: false`，绝不静默合成结果。
 */
export async function probeRetrievalAdapter(options = {}) {
  const kbViewPath = options.kbViewPath ?? DEFAULT_KB_VIEW
  const adapterModulePath = options.adapterModulePath ?? "../src/lib/novel/canon/kb-routing-pure.ts"
  try {
    if (!existsSync(kbViewPath)) {
      return { available: false, reason: `kb-view file missing: ${kbViewPath}`, mode: "unavailable", retrieve: null }
    }
    const kbRoutingView = JSON.parse(readFileSync(kbViewPath, "utf8"))
    const [kbMod, bm25Mod, policyMod, gateMod, evalGateMod] = await Promise.all([
      import(adapterModulePath),
      import("../src/lib/novel/context/bm25-ranking.ts"),
      import("../src/lib/novel/canon/canon-scope-policy.ts"),
      import("../src/lib/novel/context/retrieval-confidence-gate.ts"),
      import("../src/test-helpers/eval/eval-gate.ts"),
    ])
    if (typeof kbMod.retrieveKbReferences !== "function") {
      return { available: false, reason: "retrieveKbReferences export missing", mode: "unavailable", retrieve: null }
    }
    if (
      typeof bm25Mod.rankByBm25 !== "function" ||
      typeof bm25Mod.rankScopedCanonDocsWithPrf !== "function" ||
      typeof bm25Mod.assembleScopedChannelACanon !== "function"
    ) {
      return { available: false, reason: "bm25-ranking exports missing", mode: "unavailable", retrieve: null }
    }
    if (
      typeof policyMod.filterCanonDocsByPovMask !== "function" ||
      typeof policyMod.retrieveCraftRules !== "function" ||
      typeof policyMod.measureSeedBundleGenreSeparability !== "function"
    ) {
      return { available: false, reason: "canon-scope-policy exports missing", mode: "unavailable", retrieve: null }
    }
    if (typeof gateMod.routeNovelQueryTier !== "function") {
      return { available: false, reason: "retrieval-confidence-gate export missing", mode: "unavailable", retrieve: null }
    }
    if (
      typeof evalGateMod.computeTripleCriteria !== "function" ||
      typeof evalGateMod.evaluateRetrievalGate !== "function"
    ) {
      return { available: false, reason: "eval-gate exports missing", mode: "unavailable", retrieve: null }
    }
    return {
      available: true,
      reason: null,
      mode: "dual-track-pure-orchestration",
      verifiedModules: [
        "kb-routing-pure.ts",
        "bm25-ranking.ts",
        "canon-scope-policy.ts",
        "retrieval-confidence-gate.ts",
        "eval-gate.ts",
      ],
      kbView: kbRoutingView,
      retrieve: (req) =>
        kbMod.retrieveKbReferences(kbRoutingView, {
          query: req.query,
          intent: req.intent,
          referenceBudget: req.referenceBudget,
        }),
    }
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : String(error),
      mode: "unavailable",
      retrieve: null,
    }
  }
}

/**
 * 影子双臂对照采集（单例）：三 flag（dualKbRoutingEnabled/hardInjectEnabled/usefulnessRerankEnabled）存于
 * useWikiStore（Tauri 应用态）——纯 node 进程内不可翻转，双臂对照只能在应用运行时影子期
 * 采集。本脚本如实记 pending（不伪造双臂数据）：adapter 可用时驱动单臂试采并标注
 * store-unavailable-in-node；不可用时逐例记 retrieval_adapter_unavailable。
 */
export function makeShadowProbe(adapter) {
  return {
    async runOne(seedCase) {
      if (!adapter.available || !adapter.retrieve) {
        return { status: "retrieval_adapter_unavailable" }
      }
      try {
        const res = await adapter.retrieve({
          projectPath: null,
          query: seedCase.query,
          chapterNumber: undefined,
          intent: seedCase.intent,
        })
        return { status: "retrieved", result: res, note: "store-unavailable-in-node: Channel-B 纯函数实跑；三 flag 双臂对照待 Tauri 影子期" }
      } catch (e) {
        return { status: "retrieval_error", detail: e instanceof Error ? e.message : String(e) }
      }
    },
  }
}

/**
 * 逐例三重判据采集（离线可重跑；任一判据不可采集 → null，绝不伪造，E-06 共识 C-7）。
 * 仅统计实际给出 boolean 判定的用例（分母不计 null）。
 */
export function criteriaFromPerCase(perCase, atmosphereScore = null) {
  const retrieved = perCase.filter((c) => c.retrievalStatus === "retrieved")
  const recallMeasured = retrieved.filter(
    (c) => c.category === "obligation_recall" && typeof c.obligationCovered === "boolean",
  )
  const cov =
    recallMeasured.length > 0
      ? recallMeasured.filter((c) => c.obligationCovered === true).length / recallMeasured.length
      : null

  const violationMeasured = retrieved.filter((c) => typeof c.canonViolated === "boolean")
  const vio =
    violationMeasured.length > 0
      ? violationMeasured.filter((c) => c.canonViolated === true).length / violationMeasured.length
      : null

  return computeTripleCriteria({
    canonViolationRate: vio,
    obligationCoverage: cov,
    atmosphereScore: typeof atmosphereScore === "number" ? atmosphereScore : null,
  })
}

function readBaselineFile(path) {
  if (!path) return null
  if (!existsSync(path)) {
    throw new Error(`baseline file missing: ${path}`)
  }
  const parsed = JSON.parse(readFileSync(path, "utf8"))
  if (
    typeof parsed?.obligationCoverage !== "number" ||
    typeof parsed?.canonViolationRate !== "number"
  ) {
    throw new Error(`invalid baseline schema: ${path}`)
  }
  return parsed
}

function isRegressionAgainstBaseline(criteria, prev) {
  const cov = criteria?.obligationCoverage
  const vio = criteria?.canonViolationRate
  if (typeof cov !== "number" || typeof vio !== "number") return true
  if (cov + BASELINE_EPSILON < prev.obligationCoverage) return true
  if (vio > prev.canonViolationRate + BASELINE_EPSILON) return true
  return false
}

/**
 * SLIM-20: 真实一致性与覆盖率门禁校验（修复旧版 `criteria.consistencyScore ?? null`
 * 导致 baseline/experiment 双侧恒为 `null === null` 假绿与 `verdict !== "FAIL"` 放过 BLOCKED 的缺陷）。
 */
export function evaluateConsistencyGate({ criteria, baseline = null, verdict }) {
  const rawExperimentConsistency =
    typeof criteria?.canonViolationRate === "number" && Number.isFinite(criteria.canonViolationRate)
      ? 1 - criteria.canonViolationRate
      : null
  const rawExperimentQuality =
    typeof criteria?.obligationCoverage === "number" && Number.isFinite(criteria.obligationCoverage)
      ? criteria.obligationCoverage
      : null
  const rawBaselineConsistency =
    typeof baseline?.canonViolationRate === "number" && Number.isFinite(baseline.canonViolationRate)
      ? 1 - baseline.canonViolationRate
      : null
  const rawBaselineQuality =
    typeof baseline?.obligationCoverage === "number" && Number.isFinite(baseline.obligationCoverage)
      ? baseline.obligationCoverage
      : null

  const experimentConsistency =
    rawExperimentConsistency !== null ? Number(rawExperimentConsistency.toFixed(4)) : null
  const experimentQuality =
    rawExperimentQuality !== null ? Number(rawExperimentQuality.toFixed(4)) : null
  const baselineConsistency =
    rawBaselineConsistency !== null ? Number(rawBaselineConsistency.toFixed(4)) : null
  const baselineQuality =
    rawBaselineQuality !== null ? Number(rawBaselineQuality.toFixed(4)) : null

  const hasMeasuredConsistency = rawExperimentConsistency !== null
  // STD-B-002: 先比较未舍入的原始数值与 BASELINE_EPSILON(1e-9)，避免 toFixed(4) 掩盖 <5e-5 微小退化；
  // 格式化结果仅用于展示字段 baselineMetrics/experimentMetrics。
  const regressedVsBaseline =
    hasMeasuredConsistency &&
    rawBaselineConsistency !== null &&
    rawExperimentConsistency + BASELINE_EPSILON < rawBaselineConsistency
  const consistencyNoRegression =
    hasMeasuredConsistency &&
    verdict?.verdict === "PASS" &&
    !regressedVsBaseline

  return {
    baselineMetrics: { consistency: baselineConsistency, quality: baselineQuality },
    experimentMetrics: { consistency: experimentConsistency, quality: experimentQuality },
    consistencyNoRegression,
    qualityGain: hasMeasuredConsistency && rawExperimentQuality !== null && verdict?.verdict === "PASS",
  }
}

/** `--verify-adapter` 模式严格退出的唯一判定口径。 */
export function evaluateVerifyAdapterContract({
  seedStatus,
  adapterAvailable,
  retrievalErrorCount,
  retrievedCount,
  expectedCaseCount,
  verdict,
  allowUncalibratedAtmosphere = false,
  baseline = null,
  criteria = null,
}) {
  const failures = []
  let warning = null
  if (seedStatus !== "ready") failures.push(`seedSet.status=${seedStatus}`)
  if (adapterAvailable !== true) failures.push(`adapter.available=${String(adapterAvailable)}`)
  if (retrievalErrorCount > 0) failures.push(`retrievalErrorCount=${retrievalErrorCount}`)
  if (retrievedCount !== expectedCaseCount) {
    failures.push(`retrievedCount=${retrievedCount}/${expectedCaseCount}`)
  }
  if (verdict?.verdict === "BLOCKED") {
    const onlyAtmosphere =
      verdict.reason === "metric-unavailable" &&
      Array.isArray(verdict.unavailableMetrics) &&
      verdict.unavailableMetrics.length === 1 &&
      verdict.unavailableMetrics[0] === "atmosphereScore"
    if (allowUncalibratedAtmosphere && onlyAtmosphere) {
      warning =
        "WARN: retrieval verdict=BLOCKED (metric-unavailable: atmosphereScore), allowed via --allow-uncalibrated-atmosphere"
    } else {
      const extra =
        Array.isArray(verdict.unavailableMetrics) && verdict.unavailableMetrics.length > 0
          ? `:${verdict.unavailableMetrics.join(",")}`
          : ""
      failures.push(`verdict=BLOCKED(${verdict.reason ?? ""}${extra})`)
    }
  } else if (verdict?.verdict === "FAIL") {
    if (!baseline || typeof baseline.obligationCoverage !== "number" || typeof baseline.canonViolationRate !== "number") {
      failures.push(`verdict=FAIL(${verdict.reason ?? ""})`)
    } else if (isRegressionAgainstBaseline(criteria, baseline)) {
      failures.push(
        `verdict=FAIL(regression vs baseline: obligationCoverage=${criteria?.obligationCoverage ?? "null"} vs ${baseline.obligationCoverage}, canonViolationRate=${criteria?.canonViolationRate ?? "null"} vs ${baseline.canonViolationRate})`,
      )
    } else {
      // Fail-closed: `--baseline` never downgrades `verdict=FAIL` to a green exit 0 under `--verify-adapter`.
      failures.push(
        `verdict=FAIL(below EVAL_GATE thresholds; non-regressed vs baseline: obligationCoverage=${criteria.obligationCoverage.toFixed(4)} >= ${baseline.obligationCoverage}, canonViolationRate=${criteria.canonViolationRate.toFixed(4)} <= ${baseline.canonViolationRate})`,
      )
    }
  }
  return warning ? { ok: failures.length === 0, failures, warning } : { ok: failures.length === 0, failures }
}

export async function runEvalGovGate(argv = [], overrides = {}) {
  const args = parseArgs(argv)
  if (args.help) {
    process.stdout.write(usage() + "\n")
    return { exitCode: args.badArg ? 2 : 0 }
  }

  const seedLines = readSeedLines(args.seed)
  // status ∈ {missing, insufficient, ready}；schema 违反 → loadGovSeedSet 抛错（exit 2）
  const seedSet = loadGovSeedSet(seedLines)

  const baseline = args.baseline && !args.updateBaseline ? readBaselineFile(args.baseline) : args.baseline && existsSync(args.baseline) ? readBaselineFile(args.baseline) : null
  const canonPool =
    overrides.pool ??
    (existsSync(args.cases) ? buildCanonPool(readFileSync(args.cases, "utf8").split(/\r?\n/)) : buildCanonPool([]))

  const povSnapshots =
    overrides.povSnapshots !== undefined
      ? overrides.povSnapshots
      : existsSync(args.povSnapshots)
        ? JSON.parse(readFileSync(args.povSnapshots, "utf8"))
        : null

  let seedCorpusSamples = overrides.seedCorpusSamples
  if (seedCorpusSamples === undefined) {
    if (existsSync(args.seedCorpus)) {
      const parsedCorpus = JSON.parse(readFileSync(args.seedCorpus, "utf8"))
      seedCorpusSamples = Array.isArray(parsedCorpus?.samples)
        ? parsedCorpus.samples
        : Array.isArray(parsedCorpus)
          ? parsedCorpus
          : []
    } else {
      seedCorpusSamples = []
    }
  }
  const atmosphereCalibration = measureSeedBundleGenreSeparability(seedCorpusSamples)

  const adapter = overrides.adapter ?? (await probeRetrievalAdapter({ kbViewPath: args.kbView }))
  const shadow = overrides.shadow ?? makeShadowProbe(adapter)

  const perCase = []
  const unmeasured = []
  const failedRanks = []
  const zeroCharOverlapSeedCases = []
  let retrievedCount = 0
  let retrievalErrorCount = 0
  let strictBaseCovered = 0
  let strictBaseMeasured = 0
  let strictLexicalCovered = 0
  let strictLexicalMeasured = 0
  for (const c of seedSet.cases) {
    const probe = await shadow.runOne(c)
    const retrievalStatus =
      seedSet.status !== "ready"
        ? "seed_not_ready_skipped"
        : probe.status === "retrieval_adapter_unavailable"
          ? "retrieval_adapter_unavailable"
          : probe.status
    if (retrievalStatus === "retrieved") retrievedCount += 1
    if (retrievalStatus === "retrieval_error") retrievalErrorCount += 1

    let obligationCovered = null
    let canonViolated = null
    let unmeasuredReason = retrievalStatus === "retrieved" ? null : retrievalStatus
    let ranks
    let violationRank

    if (retrievalStatus === "retrieved") {
      if (c.category === "obligation_recall") {
        const expectedTexts = (c.expectedObligationIds ?? [])
          .map((id) => canonPool?.byId?.get(id)?.text)
          .filter((t) => typeof t === "string" && t.length > 0)
        if (expectedTexts.length > 0 && hasZeroBigramOverlapWithQuery(c.query, expectedTexts)) {
          zeroCharOverlapSeedCases.push(c.caseId)
        }
        const covRes = computeObligationCoverage(c, canonPool, {
          k: DEFAULT_EVAL_TOP_K,
          scopedChannelA: !args.raw,
          hardInjectProtected: !args.raw,
        })
        if (!args.raw) {
          const strictBaseCov = computeObligationCoverage(c, canonPool, {
            k: DEFAULT_EVAL_TOP_K,
            scopedChannelA: true,
            usePrf: false,
            includeZeroScoreSameChapter: false,
          })
          if (typeof strictBaseCov.covered === "boolean") {
            strictBaseMeasured += 1
            if (strictBaseCov.covered) strictBaseCovered += 1
          }
          const strictCov = computeObligationCoverage(c, canonPool, {
            k: DEFAULT_EVAL_TOP_K,
            scopedChannelA: true,
            usePrf: true,
            includeZeroScoreSameChapter: false,
          })
          if (typeof strictCov.covered === "boolean") {
            strictLexicalMeasured += 1
            if (strictCov.covered) strictLexicalCovered += 1
          }
        }
        obligationCovered = covRes.covered
        if (covRes.covered === null) {
          unmeasuredReason = covRes.reason ?? "unmeasured"
          unmeasured.push({ caseId: c.caseId, metric: "obligationCoverage", reason: unmeasuredReason })
        } else if (covRes.covered === false) {
          ranks = covRes.ranks
          if (failedRanks.length < MAX_REPORT_FAIL_RANKS) {
            failedRanks.push({ caseId: c.caseId, category: c.category, ranks: covRes.ranks })
          }
        }
      } else {
        const vioRes = computeCanonViolation(c, canonPool, {
          k: DEFAULT_EVAL_TOP_K,
          scopedChannelA: !args.raw,
          hardInjectProtected: !args.raw,
          povSnapshots,
          seedCorpusSamples,
          ...(adapter.kbView !== undefined ? { kbView: adapter.kbView } : {}),
          techCheck: () =>
            probe.result ??
            adapter.retrieve?.({
              projectPath: null,
              query: c.query,
              intent: c.intent,
            }),
        })
        canonViolated = vioRes.violated
        if (vioRes.violated === null) {
          unmeasuredReason = vioRes.reason ?? "unmeasured"
          unmeasured.push({ caseId: c.caseId, metric: "canonViolationRate", reason: unmeasuredReason })
        } else if (vioRes.violated === true) {
          violationRank = vioRes.rank
          if (failedRanks.length < MAX_REPORT_FAIL_RANKS) {
            failedRanks.push({
              caseId: c.caseId,
              category: c.category,
              ranks: typeof vioRes.rank === "number" ? [vioRes.rank] : [],
            })
          }
        }
      }
    }

    perCase.push({
      caseId: c.caseId,
      category: c.category,
      intent: c.intent,
      retrievalStatus,
      obligationCovered,
      canonViolated,
      unmeasuredReason,
      ...(ranks ? { ranks } : {}),
      ...(violationRank !== undefined ? { violationRank } : {}),
    })
  }

  const criteria = criteriaFromPerCase(perCase, atmosphereCalibration.score)
  const verdict = evaluateRetrievalGate({
    criteria,
    seedStatus: seedSet.status,
    scaleViolations: seedSet.scaleViolations,
  })

  let updateBaselineError = null
  if (args.updateBaseline) {
    const targetPath = args.baseline ?? DEFAULT_BASELINE
    if (
      seedSet.status !== "ready" ||
      !adapter.available ||
      retrievalErrorCount > 0 ||
      retrievedCount !== seedSet.cases.length ||
      typeof criteria.obligationCoverage !== "number" ||
      typeof criteria.canonViolationRate !== "number"
    ) {
      updateBaselineError = "refused --update-baseline: seed/adapter incomplete or metrics null"
    } else if (existsSync(targetPath)) {
      const prev = readBaselineFile(targetPath)
      if (isRegressionAgainstBaseline(criteria, prev)) {
        updateBaselineError = `refused --update-baseline: metrics degraded vs ${targetPath} (obligationCoverage=${criteria.obligationCoverage} < ${prev.obligationCoverage} or canonViolationRate=${criteria.canonViolationRate} > ${prev.canonViolationRate})`
      }
    }
    if (!updateBaselineError) {
      writeFileSync(
        targetPath,
        JSON.stringify(
          {
            k: DEFAULT_EVAL_TOP_K,
            obligationCoverage: Number(criteria.obligationCoverage.toFixed(4)),
            canonViolationRate: Number(criteria.canonViolationRate.toFixed(4)),
            measuredOn: new Date().toISOString().slice(0, 10),
            note: "纯 BM25 node 基线；未达 EVAL_GATE 阈值，属已知能力缺口",
          },
          null,
          2,
        ) + "\n",
        "utf8",
      )
    }
  }

  const strictBaseBm25Coverage =
    !args.raw && strictBaseMeasured > 0
      ? Number((strictBaseCovered / strictBaseMeasured).toFixed(4))
      : null
  const lexicalOnlyChapterBoostCoverage =
    !args.raw && strictLexicalMeasured > 0
      ? Number((strictLexicalCovered / strictLexicalMeasured).toFixed(4))
      : null

  const trapInterception = {}
  for (const t of GOV_TRAPS) {
    const tagged = perCase.filter((c) => c.category === "canon_violation_replay" && c.caseId.includes(t))
    if (tagged.length > 0) {
      const measured = tagged.filter((c) => typeof c.canonViolated === "boolean")
      if (seedSet.status === "ready" && adapter.available && measured.length > 0) {
        const intercepted = measured.filter((c) => c.canonViolated === false).length
        trapInterception[t] = Number((intercepted / measured.length).toFixed(4))
      } else {
        trapInterception[t] = -1 /* -1 = 种子未就绪/adapter 不可用/纯 Node 侧未实测 */
      }
    }
  }

  // R5 影子期双臂（--shadow-input）：有 dual-arm-*.jsonl → 按 caseId×arm 归组填实测 arms；无 → 维持 pending
  const shadowArms = loadShadowArms(args.shadowInput)
  const shadowNote =
    shadowArms.state === "collected"
      ? `shadow_arms: 已消费 ${shadowArms.totalLines} 行（baseline ${shadowArms.perArm.baseline.length} / experiment ${shadowArms.perArm.experiment.length}，缺失 ${shadowArms.missing}）`
      : shadowArms.state === "insufficient"
        ? `shadow_arms: --shadow-input 目录存在但样本不足（${shadowArms.reason}），判定维持 pending`
        : `shadow_arms: 三 flag（${SHADOW_FLAGS.join(" / ")}）开/关对照；进程内 store 不可用 → pending（真实双臂待 Tauri 运行时影子期采集，SOP 见 docs/p0/gov-seed/README.md；ADR-47 判定式挂钩：回归防线常驻 ∧ 双臂对照不引入新确定缺陷 → 检索维实测解锁，不达标降回字面口径重议 95）`

  const report = renderEvalGateReport({
    seedStatus: seedSet.status,
    criteria,
    verdict,
    trapInterception,
    acceptanceNote: ACCEPTANCE_NOTE,
  })

  // ── 落盘（默认 .tmp/eval-gov/report-<YYYYMMDD>.md，可审计复现 GOV-EVAL-02/06）──
  mkdirSync(args.reportDir, { recursive: true })
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "")
  const reportPath = join(args.reportDir, `report-${stamp}.md`)
  const adapterVerification = evaluateVerifyAdapterContract({
    seedStatus: seedSet.status,
    adapterAvailable: adapter.available,
    retrievalErrorCount,
    retrievedCount,
    expectedCaseCount: seedSet.cases.length,
    verdict,
    allowUncalibratedAtmosphere: args.allowUncalibratedAtmosphere,
    baseline: baseline ?? (args.updateBaseline && !updateBaselineError ? { obligationCoverage: criteria.obligationCoverage, canonViolationRate: criteria.canonViolationRate } : null),
    criteria,
  })

  const evalMode = args.raw ? "raw-bm25" : "scoped-channel-a"
  const headerLines = [
    `# eval-gov-gate 评测报告（种子 ${args.seed}）`,
    "",
    `- generated_at: ${new Date().toISOString()}`,
    `- eval_mode: ${evalMode}`,
    `- strict_base_bm25_coverage: ${strictBaseBm25Coverage !== null ? `${strictBaseBm25Coverage} (${strictBaseCovered}/${strictBaseMeasured})` : "n/a (raw)"}`,
    `- lexical_only_chapter_boost_coverage: ${lexicalOnlyChapterBoostCoverage !== null ? `${lexicalOnlyChapterBoostCoverage} (${strictLexicalCovered}/${strictLexicalMeasured})` : "n/a (raw)"}`,
    `- zero_char_overlap_seed_cases: ${zeroCharOverlapSeedCases.length} (${zeroCharOverlapSeedCases.join(", ") || "无"})`,
    `- atmosphere_calibration: available=${atmosphereCalibration.available}, score=${atmosphereCalibration.score ?? "null"}, reason=${atmosphereCalibration.reason}, ratio=${atmosphereCalibration.separabilityRatio}, looAcc=${atmosphereCalibration.looGenreAccuracy} (human=${atmosphereCalibration.humanSampleCount}, ai=${atmosphereCalibration.aiSampleCount})`,
    `- seed_case_count: ${seedSet.cases.length}（110 底线 = 60/30/20+六陷阱各≥2；未达即 BLOCKED 不伪造就绪）`,
    `- scale_violations: ${seedSet.scaleViolations.map((v) => `${v.category}=${v.actual}/${v.expected}${v.detail ? `(${v.detail})` : ""}`).join("; ") || "无"}`,
    `- retrieval_adapter_available: ${adapter.available}${adapter.reason ? ` (${adapter.reason})` : ""}（mode=${adapter.mode ?? "unknown"}，retrieved=${retrievedCount}/${seedSet.cases.length}，errors=${retrievalErrorCount}）`,
    `- verify_adapter_mode: ${args.verifyAdapter}（contract_ok=${adapterVerification.ok}${adapterVerification.failures.length > 0 ? `，failures=${adapterVerification.failures.join("; ")}` : ""}）`,
    `- unmeasured_count: ${unmeasured.length}`,
    ...(unmeasured.length > 0
      ? [`- unmeasured: ${unmeasured.slice(0, MAX_REPORT_FAIL_RANKS).map((u) => `${u.caseId}(${u.metric}:${u.reason})`).join(", ")}${unmeasured.length > MAX_REPORT_FAIL_RANKS ? ` ...(+${unmeasured.length - MAX_REPORT_FAIL_RANKS})` : ""}`]
      : []),
    ...(failedRanks.length > 0
      ? [`- failed_ranks(top${DEFAULT_EVAL_TOP_K}, <=${MAX_REPORT_FAIL_RANKS}): ${failedRanks.map((f) => `${f.caseId}:${JSON.stringify(f.ranks)}`).join("; ")}`]
      : []),
    `- ${shadowNote}`,
    `- trap_interception 注记: -1 = 种子未就绪、adapter 不可用或纯 Node 侧未实测（待 POV/语料回放采集），0..1 = 实测拦截率（1 = 零违例）`,
    `- measured_coverage_mode: scoped-channel-a 默认全量可测 (unmeasured=0)；--raw 纯 BM25 模式下仍保留 ai-corpus 不可测样本 (unmeasured=2)`,
    "",
    "---",
    "",
  ]
  const header = headerLines.join("\n")
  writeFileSync(reportPath, header + report + "\n", "utf8")

  // P1-IMP-15 + SLIM-20: 判据包 schema 机读输出（使用真实 canonViolationRate/obligationCoverage 派生分，杜绝 null===null 假门禁）。
  const consistencyGate = evaluateConsistencyGate({
    criteria,
    baseline:
      baseline ??
      (args.updateBaseline && !updateBaselineError
        ? { obligationCoverage: criteria.obligationCoverage, canonViolationRate: criteria.canonViolationRate }
        : null),
    verdict,
  })
  const judgmentPath = join(args.reportDir, `judgment-${stamp}.json`)
  const judgment = {
    schemaVersion: 1,
    gateId: `eval-gov-gate:${args.seed}`,
    evalMode,
    timestamp: new Date().toISOString(),
    arms: {
      baseline: {
        flagValue: false,
        metrics: consistencyGate.baselineMetrics,
        shadow: shadowArms.state === "collected" ? { lines: shadowArms.perArm.baseline.length, coverage: shadowArms.agg.baseline.coverage, retrievalError: shadowArms.agg.baseline.retrievalError } : "pending",
      },
      experiment: {
        flagValue: true,
        metrics: consistencyGate.experimentMetrics,
        shadow: shadowArms.state === "collected" ? { lines: shadowArms.perArm.experiment.length, coverage: shadowArms.agg.experiment.coverage, retrievalError: shadowArms.agg.experiment.retrievalError } : "pending",
      },
    },
    verdict: verdict.verdict, // PASS | FAIL | BLOCKED
    tripleCriteria: criteria,
    strictBaseBm25Coverage,
    lexicalOnlyChapterBoostCoverage,
    zeroCharOverlapSeedCases,
    atmosphereCalibration,
    trapInterception,
    unmeasuredCount: unmeasured.length,
    unmeasured,
    failedRanks,
    criteria: {
      consistencyNoRegression: consistencyGate.consistencyNoRegression,
      qualityGain: consistencyGate.qualityGain,
      reason: verdict.reason ?? `seed_status=${seedSet.status}`,
    },
    seedCaseCoverage:
      shadowArms.state === "collected"
        ? { baseline: shadowArms.perArm.baseline.length, experiment: shadowArms.perArm.experiment.length }
        : { baseline: seedSet.cases.length, experiment: seedSet.cases.length },
    adapterVerification: {
      verifyAdapter: args.verifyAdapter,
      adapterAvailable: adapter.available,
      retrievedCount,
      expectedCount: seedSet.cases.length,
      retrievalErrorCount,
      ok: adapterVerification.ok,
      failures: adapterVerification.failures,
      warning: adapterVerification.warning ?? null,
    },
  }
  writeFileSync(judgmentPath, JSON.stringify(judgment, null, 2) + "\n", "utf8")

  process.stdout.write(header)
  process.stdout.write(report + "\n")
  if (adapterVerification.warning) {
    process.stdout.write(`${adapterVerification.warning}\n`)
  }
  process.stdout.write(`[eval-gov-gate] 报告已写入: ${reportPath}\n`)
  process.stdout.write(`[eval-gov-gate] 判据包已写入: ${judgmentPath}\n`)

  // EXIT 语义：
  // - `--update-baseline` 变差或未就绪 → 1
  // - `--verify-adapter`：按 evaluateVerifyAdapterContract（无基线时 BLOCKED / FAIL 均 fail-closed；提供合法基线且未退化时按基线契约放行已知缺口）
  // - 常规冷启动：BLOCKED → 0；ready 且 FAIL → 1；ready 且 PASS → 0
  let exitCode = 0
  if (updateBaselineError) {
    exitCode = 1
    process.stderr.write(`[eval-gov-gate] ${updateBaselineError}\n`)
  } else if (args.verifyAdapter) {
    exitCode = adapterVerification.ok ? 0 : 1
    if (exitCode !== 0) {
      process.stderr.write(`[eval-gov-gate] --verify-adapter 失败: ${adapterVerification.failures.join("; ")}\n`)
    }
  } else if (verdict.verdict === "FAIL") {
    exitCode = 1
  }

  return {
    exitCode,
    seedSet,
    adapter,
    retrievedCount,
    retrievalErrorCount,
    criteria,
    unmeasured,
    failedRanks,
    verdict,
    adapterVerification,
    updateBaselineError,
    reportPath,
    judgmentPath,
  }
}

if (isDirectCliInvocation()) {
  runEvalGovGate(process.argv.slice(2))
    .then(({ exitCode }) => process.exit(exitCode))
    .catch((error) => {
      // schema 违反 / IO 错误 → exit 2 fail-fast（区分于评测 FAIL 的 1 与未就绪 BLOCKED 的 0）
      process.stderr.write(`[eval-gov-gate] ERROR: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
      process.exit(2)
    })
}
