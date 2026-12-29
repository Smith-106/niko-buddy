#!/usr/bin/env node
/**
 * Production-bundle parse/compile startup budget gate (D7.4, #203.10 scope disclosure).
 *
 * Scope: this Node gate measures **entry asset size + disk read + V8 parse/compile only**
 * (it does NOT link/evaluate modules or measure real WebView2/React first-paint hydration;
 * end-to-end cold launch timing is enforced by `desktop-smoke-windows`).
 *   1. Parses `dist/index.html` and discovers all entry-linked JS/CSS assets.
 *   2. Measures disk read latency across all entry assets (repeated cold/warm passes).
 *   3. Measures real V8 script parse/compile latency via `new vm.SourceTextModule` /
 *      `vm.Script` on the actual minified entry JS chunks.
 *   4. Enforces strict ms & asset-count budgets at multiplier=1 by default (override via `PERF_GATE_MULTIPLIER` only when explicitly needed).
 *
 * Usage:
 *   node scripts/bench-startup.mjs [--json] [--dist <dir>]
 */
import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"
import { performance } from "node:perf_hooks"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const MULTIPLIER = Number(process.env.PERF_GATE_MULTIPLIER ?? "1") || 1

export const STARTUP_BUDGETS = {
  maxEntryScriptCount: 12,
  maxEntryRawKiB: 1_850,
  /** Cold first-pass disk read across all entry assets (~4ms baseline -> ~3-6x budget). */
  maxColdDiskReadMs: Math.round(25 * MULTIPLIER),
  /** Warm disk read p95 (iterations 1..N-1 excluding cold pass; ~4ms baseline -> ~3.5x budget). */
  maxDiskReadP95Ms: Math.round(15 * MULTIPLIER),
  /** Cold first-pass V8 SourceTextModule parse/compile (~17ms baseline -> ~3.8x budget). */
  maxColdV8CompileMs: Math.round(65 * MULTIPLIER),
  /** Warm V8 parse/compile p95 (iterations 1..N-1 excluding cold pass; ~18ms baseline -> ~3x budget). */
  maxV8CompileP95Ms: Math.round(55 * MULTIPLIER),
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return Number(sorted[idx].toFixed(3))
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const avg = sorted.reduce((acc, v) => acc + v, 0) / Math.max(1, sorted.length)
  return {
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    avg: Number(avg.toFixed(3)),
  }
}

/**
 * Strip top-level ESM `import` / `export` syntax lightly into a V8-compilable script
 * wrapper ONLY when vm.SourceTextModule is unavailable, so V8 still parses the full
 * function/expression AST of the actual production bundle.
 */
function compileJsChunkInV8(code, filename) {
  if (typeof vm.SourceTextModule === "function") {
    new vm.SourceTextModule(code, { identifier: filename })
    return "SourceTextModule"
  }
  // Wrap as async function body after neutralizing static import/export statements
  // while keeping all runtime code & expression complexity intact for V8 parser.
  const scriptSafe = code
    .replace(/\bimport\s*\(/g, "void(")
    .replace(/\bimport\.meta\b/g, "({url:''})")
    .replace(/(^|[;}\n])\s*import\s*(?:[^;"'\n]*?\s*from\s*)?["'][^"']+["']\s*;?/g, "$1")
    .replace(/(^|[;}\n])\s*export\s+(?:default\s+)?(?=(?:async\s+)?(?:function|class|const|let|var|\{|\[|\(|[A-Za-z_$]))/g, "$1")
    .replace(/(^|[;}\n])\s*export\s*\{[^}]*\}\s*(?:from\s*["'][^"']+["'])?\s*;?/g, "$1")
  new vm.Script(`(async()=>{${scriptSafe}\n})`, { filename })
  return "Script"
}

export function runStartupBenchmark(
  distDir = path.join(ROOT, "dist"),
  { iterations = 15, budgets = STARTUP_BUDGETS } = {},
) {
  const indexHtmlPath = path.join(distDir, "index.html")
  const assetsDir = path.join(distDir, "assets")
  const failures = []

  if (!fs.existsSync(indexHtmlPath)) {
    return {
      ok: false,
      failures: [`Missing dist/index.html at ${indexHtmlPath} (run vite build first)`],
      metrics: null,
    }
  }
  if (!fs.existsSync(assetsDir)) {
    return {
      ok: false,
      failures: [`Missing dist/assets at ${assetsDir}`],
      metrics: null,
    }
  }

  const indexHtml = fs.readFileSync(indexHtmlPath, "utf8")
  const entryScripts = []
  const entryStyles = []
  const seenScripts = new Set()
  const seenStyles = new Set()

  for (const m of indexHtml.matchAll(/(?:src|href)=["']\.?\/?assets\/([^"']+\.js)["']/g)) {
    if (!seenScripts.has(m[1])) {
      seenScripts.add(m[1])
      entryScripts.push(m[1])
    }
  }
  for (const m of indexHtml.matchAll(/href=["']\.?\/?assets\/([^"']+\.css)["']/g)) {
    if (!seenStyles.has(m[1])) {
      seenStyles.add(m[1])
      entryStyles.push(m[1])
    }
  }

  if (entryScripts.length === 0) {
    return {
      ok: false,
      failures: ["No entry JS scripts referenced in dist/index.html"],
      metrics: null,
    }
  }

  const diskSamples = []
  const compileSamples = []
  let totalRawBytes = 0
  let compileMode = "Script"
  let compileFailures = 0
  const compileFailureSamples = []

  for (let i = 0; i < iterations; i += 1) {
    const readStart = performance.now()
    const loadedScripts = []
    let bytesThisPass = Buffer.byteLength(indexHtml, "utf8")
    for (const rel of entryScripts) {
      const full = path.join(assetsDir, rel)
      const content = fs.readFileSync(full, "utf8")
      bytesThisPass += Buffer.byteLength(content, "utf8")
      loadedScripts.push({ rel, content })
    }
    for (const rel of entryStyles) {
      const full = path.join(assetsDir, rel)
      const content = fs.readFileSync(full, "utf8")
      bytesThisPass += Buffer.byteLength(content, "utf8")
    }
    diskSamples.push(performance.now() - readStart)
    totalRawBytes = bytesThisPass

    const compileStart = performance.now()
    for (const chunk of loadedScripts) {
      try {
        compileMode = compileJsChunkInV8(chunk.content, chunk.rel)
      } catch (err) {
        compileFailures += 1
        if (compileFailureSamples.length < 3) {
          compileFailureSamples.push(`${chunk.rel}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }
    compileSamples.push(performance.now() - compileStart)
  }

  const warmDiskSamples = diskSamples.length > 1 ? diskSamples.slice(1) : diskSamples
  const warmCompileSamples = compileSamples.length > 1 ? compileSamples.slice(1) : compileSamples
  const diskRead = summarize(warmDiskSamples)
  const v8Compile = summarize(warmCompileSamples)
  const coldDiskReadMs = Number((diskSamples[0] ?? 0).toFixed(3))
  const coldV8CompileMs = Number((compileSamples[0] ?? 0).toFixed(3))
  const entryRawKiB = Number((totalRawBytes / 1024).toFixed(2))
  const effMaxColdDisk = budgets.maxColdDiskReadMs ?? STARTUP_BUDGETS.maxColdDiskReadMs
  const effMaxColdCompile = budgets.maxColdV8CompileMs ?? STARTUP_BUDGETS.maxColdV8CompileMs

  if (compileFailures > 0) {
    failures.push(
      `V8 parse/compile failed on ${compileFailures} chunk pass(es) (run with --experimental-vm-modules for ESM): ${compileFailureSamples.join("; ")}`,
    )
  }
  if (entryScripts.length > budgets.maxEntryScriptCount) {
    failures.push(`Entry JS script count ${entryScripts.length} > budget ${budgets.maxEntryScriptCount}`)
  }
  if (entryRawKiB > budgets.maxEntryRawKiB) {
    failures.push(`Entry raw payload ${entryRawKiB} KiB > budget ${budgets.maxEntryRawKiB} KiB`)
  }
  if (coldDiskReadMs > effMaxColdDisk) {
    failures.push(`Entry cold disk read ${coldDiskReadMs}ms > budget ${effMaxColdDisk}ms`)
  }
  if (diskRead.p95 > budgets.maxDiskReadP95Ms) {
    failures.push(`Entry disk read p95 ${diskRead.p95}ms > budget ${budgets.maxDiskReadP95Ms}ms`)
  }
  if (coldV8CompileMs > effMaxColdCompile) {
    failures.push(`Entry cold V8 parse/compile ${coldV8CompileMs}ms > budget ${effMaxColdCompile}ms`)
  }
  if (v8Compile.p95 > budgets.maxV8CompileP95Ms) {
    failures.push(`Entry V8 parse/compile p95 ${v8Compile.p95}ms > budget ${budgets.maxV8CompileP95Ms}ms`)
  }

  return {
    ok: failures.length === 0,
    failures,
    metrics: {
      entryScriptCount: entryScripts.length,
      entryStyleCount: entryStyles.length,
      entryScripts,
      entryRawKiB,
      compileMode,
      compileFailures,
      iterations,
      warmIterations: warmDiskSamples.length,
      coldDiskReadMs,
      diskReadMs: diskRead,
      coldV8CompileMs,
      v8CompileMs: v8Compile,
      budgets,
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const jsonMode = args.includes("--json")
  const distIdx = args.indexOf("--dist")
  const distDir = distIdx >= 0 && args[distIdx + 1] ? path.resolve(args[distIdx + 1]) : path.join(ROOT, "dist")
  const result = runStartupBenchmark(distDir)
  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2))
  } else if (result.ok) {
    const m = result.metrics
    console.log(
      `bench:startup OK (real dist/ bundle, mode=${m.compileMode}): ` +
        `scripts=${m.entryScriptCount}, raw=${m.entryRawKiB}KiB (<=${m.budgets.maxEntryRawKiB}KiB), ` +
        `diskRead cold=${m.coldDiskReadMs}ms p50=${m.diskReadMs.p50}ms p95=${m.diskReadMs.p95}ms (<=${m.budgets.maxDiskReadP95Ms}ms), ` +
        `v8Compile cold=${m.coldV8CompileMs}ms p50=${m.v8CompileMs.p50}ms p95=${m.v8CompileMs.p95}ms (<=${m.budgets.maxV8CompileP95Ms}ms)`,
    )
  } else {
    console.error("bench:startup FAILED:")
    for (const f of result.failures) console.error(`  - ${f}`)
    if (result.metrics) console.error(JSON.stringify(result.metrics))
  }
  process.exit(result.ok ? 0 : 1)
}
