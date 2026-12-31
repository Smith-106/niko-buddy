#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
/**
 * verify-changed.mjs — 基于 git 改动范围的分层门禁脚本（编码内环提速）。
 *
 * 按改动文件类型动态规划三阶段流水线（阶段内并行，阶段间严格串行，vitest 与 cargo 绝不并发）：
 *   Phase 1（静态检查）：增量 tsc、改动文件 eslint + boundaries、consistency、complexity/size 棘轮、dead-exports、按需 gen:check
 *   Phase 2（关联单测）：vitest related（与 test:mocks 排除集一致）+ graph-view 独立串行；超阈值自动 SKIP-LARGE
 *   Phase 3（Rust 增量）：cargo fmt --check + 按模块路径派生的 cargo test --lib -j 2 过滤执行
 *
 * 用法：
 *   node scripts/verify-changed.mjs [--base <ref>] [--dry-run] [--no-test] [--no-rust] [--json]
 */

import { execFileSync, spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const MAX_RELATED_FILES = 150
const MAX_RELATED_CHARS = 6000

const TS_EXT_RE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/i
const SPEC_FILE_RE = /(?:^|\/)[^/]+\.(?:spec|test)\.[^/]+$/i
const RUST_SRC_RE = /^src-tauri\/.*\.rs$/i
const CARGO_MANIFEST_RE = /(?:^|\/)Cargo\.(?:toml|lock)$/i
const DOCS_RE = /\.md$/i
const GRAPH_DIR_RE = /^src\/components\/graph\//
const ESLINT_SCOPE_RE = /^(?:src|scripts|e2e|eval-harness|extension|analytics-worker\/src)\//
const NODE_TEST_SPEC_SET = new Set(["scripts/residual-rewrite-toolkit.spec.mjs"])

// 与 scripts/check-generated.mjs 的 10 项生成物/输入源保持对齐
const GENERATED_INPUT_PATTERNS = [
  /(?:^|\/)[^/]+\.generated\.(?:ts|json)$/i,
  /^src-tauri\/src\//,
  /^src\/commands\//,
  /^src\/lib\/novel\//,
  /^docs\/p2\/anti-ai-thresholds\.json$/,
  /^eval-harness\/kb-eval\//,
  /^scripts\/(?:gen-|generate-anti-ai-|build-internal-eval-set|check-ipc-wire-parity|check-generated)/,
]

// 与 package.json test:mocks 保持一致的排除项（外加 graph-view 独立串行处理）
const VITEST_EXCLUDES = [
  "--exclude=**/*.real-llm.test.ts",
  "--exclude=**/*.real-llm.spec.ts",
  "--exclude=**/*.bench.ts",
  "--exclude=**/archive/**",
  "--exclude=**/.worktrees/**",
  "--exclude=**/.codex-temp/**",
  "--exclude=**/superpowers-main/**",
  "--exclude=**/SKILL/**",
  "--exclude=**/superpowers/**",
  "--exclude=scripts/l9-*",
  "--exclude=**/graph-view.spec.tsx",
]

function normalizePath(p) {
  return String(p ?? "").trim().replace(/\\/g, "/")
}

function uniqueSorted(list) {
  return [...new Set(list.filter(Boolean))].sort()
}

function matchesGeneratedInput(relPath) {
  return GENERATED_INPUT_PATTERNS.some((re) => re.test(relPath))
}

/**
 * 将相对路径列表按改动类别分类。
 */
export function classifyChangedFiles(paths) {
  const result = {
    ts: [],
    tsSrc: [],
    specs: [],
    rust: [],
    cargoManifest: [],
    docs: [],
    generatedInputs: [],
    graph: [],
    other: [],
  }

  for (const raw of uniqueSorted((paths ?? []).map(normalizePath))) {
    let matchedPrimary = false

    if (TS_EXT_RE.test(raw)) {
      result.ts.push(raw)
      if (raw.startsWith("src/")) result.tsSrc.push(raw)
      matchedPrimary = true
    }
    if (SPEC_FILE_RE.test(raw)) {
      result.specs.push(raw)
      matchedPrimary = true
    }
    if (RUST_SRC_RE.test(raw)) {
      result.rust.push(raw)
      matchedPrimary = true
    }
    if (CARGO_MANIFEST_RE.test(raw)) {
      result.cargoManifest.push(raw)
      matchedPrimary = true
    }
    if (DOCS_RE.test(raw)) {
      result.docs.push(raw)
      matchedPrimary = true
    }
    if (GRAPH_DIR_RE.test(raw)) {
      result.graph.push(raw)
    }
    if (matchesGeneratedInput(raw)) {
      result.generatedInputs.push(raw)
    }
    if (!matchedPrimary) {
      result.other.push(raw)
    }
  }

  return result
}

/**
 * 根据 Rust 相关改动路径派生 cargo test --lib 过滤模块列表。
 * 涉及 lib.rs / main.rs / tests/ / build.rs / Cargo.* 时返回 null（表示跑全量 --lib）。
 */
export function deriveRustTestFilters(paths) {
  const filters = []
  for (const raw of uniqueSorted((paths ?? []).map(normalizePath))) {
    if (
      CARGO_MANIFEST_RE.test(raw) ||
      raw === "src-tauri/build.rs" ||
      raw === "src-tauri/src/lib.rs" ||
      raw === "src-tauri/src/main.rs" ||
      raw.startsWith("src-tauri/tests/")
    ) {
      return null
    }
    const m = raw.match(/^src-tauri\/src\/(.+)\.rs$/i)
    if (!m) continue
    const segments = m[1].split("/").filter(Boolean)
    if (segments[segments.length - 1] === "mod") {
      segments.pop()
    }
    if (segments.length === 0) return null
    filters.push(segments.join("::"))
  }
  return uniqueSorted(filters)
}

function buildStaticPhase(classified, opts) {
  const { nodeBin, rootDir, deletedSet } = opts
  const tasks = []

  if (classified.ts.length > 0) {
    const tscBin = resolve(rootDir, "node_modules/typescript/bin/tsc")
    const eslintBin = resolve(rootDir, "node_modules/eslint/bin/eslint.js")
    const lintFiles = classified.ts.filter((f) => ESLINT_SCOPE_RE.test(f) && !deletedSet.has(f))

    tasks.push({
      name: "typecheck:incremental",
      cmd: nodeBin,
      args: [
        tscBin,
        "-p",
        "tsconfig.app.json",
        "--incremental",
        "--noEmit",
        "--tsBuildInfoFile",
        ".tmp/tsconfig.app.tsbuildinfo",
        "--pretty",
      ],
      then: {
        cmd: nodeBin,
        args: [
          tscBin,
          "-p",
          "tsconfig.node.json",
          "--incremental",
          "--noEmit",
          "--tsBuildInfoFile",
          ".tmp/tsconfig.node.tsbuildinfo",
          "--pretty",
        ],
      },
    })

    if (lintFiles.length > 0) {
      tasks.push({
        name: "eslint:changed",
        cmd: nodeBin,
        args: [
          eslintBin,
          "--cache",
          "--cache-location",
          ".tmp/.eslintcache",
          "--max-warnings=0",
          ...lintFiles,
        ],
        then: { cmd: nodeBin, args: ["scripts/check-boundaries.mjs"] },
      })
    } else {
      tasks.push({ name: "boundaries", cmd: nodeBin, args: ["scripts/check-boundaries.mjs"] })
    }

    tasks.push({ name: "consistency", cmd: nodeBin, args: ["scripts/check-consistency.mjs"] })
    tasks.push({ name: "complexity-ratchet", cmd: nodeBin, args: ["scripts/check-complexity-ratchet.mjs"] })
    tasks.push({ name: "size-ratchet", cmd: nodeBin, args: ["scripts/check-size-ratchet.mjs"] })
    tasks.push({ name: "dead-exports", cmd: nodeBin, args: ["scripts/check-dead-exports.mjs"] })
    if (classified.generatedInputs.length > 0) {
      tasks.push({ name: "gen:check", cmd: nodeBin, args: ["scripts/check-generated.mjs"] })
    }
  } else {
    if (classified.docs.length > 0 || classified.other.length > 0) {
      tasks.push({ name: "consistency", cmd: nodeBin, args: ["scripts/check-consistency.mjs"] })
    }
    if (classified.generatedInputs.length > 0) {
      tasks.push({ name: "gen:check", cmd: nodeBin, args: ["scripts/check-generated.mjs"] })
    }
  }

  return tasks.length > 0 ? { id: 1, name: "static", parallel: true, tasks } : null
}

function buildTestPhase(classified, opts) {
  if (opts.noTest) return null
  if (classified.tsSrc.length === 0 && classified.specs.length === 0) return null

  const { nodeBin, rootDir, deletedSet, maxRelatedFiles, maxRelatedChars } = opts
  const vitestBin = resolve(rootDir, "node_modules/vitest/vitest.mjs")
  const targets = uniqueSorted([...classified.tsSrc, ...classified.specs]).filter(
    (f) => !deletedSet.has(f) && !NODE_TEST_SPEC_SET.has(f),
  )

  if (targets.length === 0 && classified.graph.length === 0) return null

  const joinedLen = targets.join(" ").length
  if (targets.length > maxRelatedFiles || joinedLen > maxRelatedChars) {
    return {
      id: 2,
      name: "test",
      parallel: false,
      tasks: [],
      skipReason: "SKIP-LARGE",
      skipMessage: `改动面过大（${targets.length} 个文件 / ${joinedLen} 字符），请运行 npm run test:mocks`,
    }
  }

  const tasks = []
  const relatedTargets = targets.filter((f) => f !== "src/components/graph/graph-view.spec.tsx")
  if (relatedTargets.length > 0) {
    tasks.push({
      name: "vitest:related",
      cmd: nodeBin,
      args: [vitestBin, "related", "--run", "--passWithNoTests", ...VITEST_EXCLUDES, ...relatedTargets],
    })
  }
  if (classified.graph.length > 0) {
    tasks.push({
      name: "vitest:graph-view",
      cmd: nodeBin,
      args: [vitestBin, "run", "src/components/graph/graph-view.spec.tsx", "--no-file-parallelism"],
    })
  }

  return tasks.length > 0 ? { id: 2, name: "test", parallel: false, tasks } : null
}

function buildRustPhase(classified, opts) {
  if (opts.noRust) return null
  if (classified.rust.length === 0 && classified.cargoManifest.length === 0) return null

  const filters = deriveRustTestFilters([...classified.rust, ...classified.cargoManifest])
  const testArgs = ["test", "--manifest-path", "src-tauri/Cargo.toml", "--lib", "-j", "2"]
  if (filters && filters.length > 0) {
    testArgs.push("--", ...filters)
  }

  return {
    id: 3,
    name: "rust",
    parallel: false,
    rustFilters: filters,
    tasks: [
      {
        name: "cargo:fmt",
        cmd: "cargo",
        args: ["fmt", "--manifest-path", "src-tauri/Cargo.toml", "--check"],
      },
      {
        name: "cargo:test:lib",
        cmd: "cargo",
        args: testArgs,
      },
    ],
  }
}

/**
 * 根据分类结果与选项构造分阶段任务执行计划。
 */
export function buildPlan(classified, options = {}) {
  const opts = {
    noTest: Boolean(options.noTest),
    noRust: Boolean(options.noRust),
    nodeBin: options.nodeBin ?? process.execPath,
    rootDir: options.rootDir ?? ROOT,
    deletedSet: new Set((options.deletedPaths ?? []).map(normalizePath)),
    maxRelatedFiles: options.maxRelatedFiles ?? MAX_RELATED_FILES,
    maxRelatedChars: options.maxRelatedChars ?? MAX_RELATED_CHARS,
  }

  const phases = [
    buildStaticPhase(classified, opts),
    buildTestPhase(classified, opts),
    buildRustPhase(classified, opts),
  ].filter(Boolean)

  return { phases }
}

function runGitLines(args, rootDir) {
  const out = execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: rootDir,
    encoding: "utf8",
  })
  return out
    .split(/\r?\n/)
    .map(normalizePath)
    .filter(Boolean)
}

function collectChangedFiles(baseRef, rootDir) {
  const headDiff = runGitLines(["diff", "--name-only", "HEAD"], rootDir)
  const untracked = runGitLines(["ls-files", "--others", "--exclude-standard"], rootDir)
  const deleted = runGitLines(["diff", "--name-only", "--diff-filter=D", "HEAD"], rootDir)
  const baseDiff = baseRef ? runGitLines(["diff", "--name-only", `${baseRef}...HEAD`], rootDir) : []
  return {
    all: uniqueSorted([...headDiff, ...untracked, ...baseDiff]),
    deleted: uniqueSorted(deleted),
  }
}

function buildTaskEnv() {
  const existing = process.env.NODE_OPTIONS ?? ""
  if (existing.includes("--max-old-space-size")) return process.env
  return {
    ...process.env,
    NODE_OPTIONS: [existing, "--max-old-space-size=8192"].filter(Boolean).join(" "),
  }
}

function execStep(cmd, args, rootDir) {
  return new Promise((resolveStep) => {
    const child = spawn(cmd, args, {
      cwd: rootDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildTaskEnv(),
    })
    let stdout = ""
    let stderr = ""
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8")
    })
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8")
    })
    child.on("close", (code, signal) => {
      resolveStep({ exitCode: code ?? 1, signal: signal ?? null, stdout, stderr })
    })
    child.on("error", (err) => {
      resolveStep({ exitCode: 1, signal: null, stdout, stderr: `${stderr}\n${err.message}` })
    })
  })
}

async function runTask(task, rootDir) {
  const startMs = Date.now()
  const first = await execStep(task.cmd, task.args, rootDir)
  if (first.exitCode !== 0 || !task.then) {
    return { ...first, name: task.name, durationMs: Date.now() - startMs }
  }
  const second = await execStep(task.then.cmd, task.then.args, rootDir)
  return {
    name: task.name,
    exitCode: second.exitCode,
    signal: second.signal,
    durationMs: Date.now() - startMs,
    stdout: `${first.stdout}\n${second.stdout}`,
    stderr: `${first.stderr}\n${second.stderr}`,
  }
}

function parseCliArgs(argv) {
  const opts = { base: null, dryRun: false, noTest: false, noRust: false, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--dry-run") opts.dryRun = true
    else if (arg === "--no-test") opts.noTest = true
    else if (arg === "--no-rust") opts.noRust = true
    else if (arg === "--json") opts.json = true
    else if (arg === "--base" && i + 1 < argv.length) {
      opts.base = argv[i + 1]
      i += 1
    } else if (arg.startsWith("--base=")) {
      opts.base = arg.slice("--base=".length)
    }
  }
  return opts
}

function printDryRun(classified, plan, jsonMode) {
  if (jsonMode) {
    console.log(JSON.stringify({ mode: "dry-run", classified, plan }, null, 2))
    return
  }
  console.log("[verify:changed] DRY-RUN 改动分类：")
  for (const [key, files] of Object.entries(classified)) {
    if (files.length > 0) {
      console.log(`  - ${key} (${files.length}): ${files.slice(0, 8).join(", ")}${files.length > 8 ? " ..." : ""}`)
    }
  }
  console.log("[verify:changed] DRY-RUN 执行计划：")
  for (const phase of plan.phases) {
    if (phase.skipReason) {
      console.log(`  Phase ${phase.id} (${phase.name}): ${phase.skipReason} -- ${phase.skipMessage}`)
      continue
    }
    const modeLabel = phase.parallel ? "并行" : "串行"
    console.log(`  Phase ${phase.id} (${phase.name}, ${modeLabel}):`)
    for (const t of phase.tasks) {
      const cmdPreview = [t.cmd, ...t.args].join(" ")
      console.log(`    * ${t.name}: ${cmdPreview.slice(0, 180)}${cmdPreview.length > 180 ? " ..." : ""}`)
    }
  }
}

async function runPlan(plan, rootDir) {
  const results = []
  const skipped = []

  for (const phase of plan.phases) {
    if (phase.skipReason) {
      skipped.push({ phase: phase.name, reason: phase.skipReason, message: phase.skipMessage })
      continue
    }
    if (phase.parallel) {
      const phaseResults = await Promise.all(phase.tasks.map((task) => runTask(task, rootDir)))
      results.push(...phaseResults)
    } else {
      for (const task of phase.tasks) {
        results.push(await runTask(task, rootDir))
      }
    }
  }

  return { results, skipped }
}

async function main(argv = process.argv.slice(2)) {
  const cli = parseCliArgs(argv)
  const changed = collectChangedFiles(cli.base, ROOT)

  if (changed.all.length === 0) {
    if (cli.json) {
      console.log(JSON.stringify({ status: "no-changes", changed: [], phases: [] }, null, 2))
    } else {
      console.log("[verify:changed] no changes")
    }
    process.exit(0)
  }

  const classified = classifyChangedFiles(changed.all)
  const plan = buildPlan(classified, {
    noTest: cli.noTest,
    noRust: cli.noRust,
    deletedPaths: changed.deleted,
    rootDir: ROOT,
  })

  if (cli.dryRun) {
    printDryRun(classified, plan, cli.json)
    process.exit(0)
  }

  const startMs = Date.now()
  const { results, skipped } = await runPlan(plan, ROOT)
  const totalSec = ((Date.now() - startMs) / 1000).toFixed(2)
  const failed = results.filter((r) => r.exitCode !== 0)

  if (cli.json) {
    console.log(
      JSON.stringify(
        {
          status: failed.length === 0 ? "PASS" : "FAIL",
          durationSec: Number(totalSec),
          classified,
          results: results.map(({ name, exitCode, durationMs }) => ({ name, exitCode, durationMs })),
          skipped,
        },
        null,
        2,
      ),
    )
    process.exit(failed.length === 0 ? 0 : 1)
  }

  for (const res of results) {
    const sec = (res.durationMs / 1000).toFixed(2)
    const status = res.exitCode === 0 ? "PASS" : "FAIL"
    console.log(`[verify:changed] ${status} ${res.name} (${sec}s)`)
    if (res.exitCode !== 0) {
      if (res.stdout.trim()) console.error(res.stdout.trim())
      if (res.stderr.trim()) console.error(res.stderr.trim())
    }
  }
  for (const sk of skipped) {
    console.log(`[verify:changed] SKIP ${sk.phase} (${sk.reason}: ${sk.message})`)
  }

  console.log(
    `[verify:changed] RESULT: ${results.length - failed.length}/${results.length} passed, ${skipped.length} skipped in ${totalSec}s`,
  )
  console.log("[verify:changed] 提醒：提交 / 打包前仍需跑 1 次全量门禁（见 docs/governance/auto-decision-policy.md）")
  process.exit(failed.length === 0 ? 0 : 1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
