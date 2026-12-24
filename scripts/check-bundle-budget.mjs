#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
/**
 * Bundle size budget gate (D7.4).
 *
 * Inspects `dist/index.html` and `dist/assets/*.{js,css}` produced by `vite build`
 * and enforces strict raw + gzip ceilings so accidental dependency bloat or
 * broken code-splitting fails CI immediately.
 */

import fs from "node:fs"
import path from "node:path"
import zlib from "node:zlib"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

export const DEFAULT_BUNDLE_BUDGET = {
  /** Max gzipped size of all entry-linked JS modules referenced by dist/index.html (KiB). Baseline v2.48.2: ~445 KiB. */
  maxEntryJsGzipKiB: 495,
  /** Max gzipped size of any single JS chunk under dist/assets/ (KiB). Post-Monaco baseline canon-dual-write: ~481 KiB (mermaid-vendor: ~473 KiB). */
  maxSingleJsChunkGzipKiB: 530,
  /** Max gzipped size of any non-vendor business JS chunk under dist/assets/ (KiB). Baseline canon-dual-write (post pinyin-vendor split): ~481 KiB. */
  maxBusinessJsChunkGzipKiB: 490,
  /** Max total gzipped size of all JS assets under dist/assets/ (KiB). Post-Monaco baseline: ~5435 KiB (locks out ~577 KiB monaco-vendor). */
  maxTotalJsGzipKiB: 5_750,
  /** Max total gzipped size of all CSS assets under dist/assets/ (KiB). Post-Monaco baseline: ~37.4 KiB. */
  maxTotalCssGzipKiB: 48,
  /** Max raw size of any single non-JS/CSS static asset under dist/assets/ (KiB). Baseline KaTeX font: ~62 KiB (logo compressed 954 -> 9.2 KiB). */
  maxStaticAssetKiB: 100,
}

const VENDOR_CHUNK_RE = /-vendor-[^/\\]+\.js$/
const SOURCEMAP_DIRECTIVE_RE = /\/[/*]#\s*sourceMappingURL=/

function collectSourceMapFiles(dir, relPrefix = "") {
  const found = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      found.push(...collectSourceMapFiles(full, rel))
    } else if (entry.isFile() && entry.name.endsWith(".map")) {
      found.push(rel)
    }
  }
  return found
}

function gzipSizeBytes(buf) {
  return zlib.gzipSync(buf, { level: 9 }).byteLength
}

function toKiB(bytes) {
  return Number((bytes / 1024).toFixed(2))
}

export function evaluateBundleBudget(distDir = path.join(ROOT, "dist"), budget = DEFAULT_BUNDLE_BUDGET) {
  const indexHtmlPath = path.join(distDir, "index.html")
  const assetsDir = path.join(distDir, "assets")
  const failures = []

  if (!fs.existsSync(indexHtmlPath)) {
    failures.push(`Missing dist/index.html at ${indexHtmlPath} (run vite build first)`)
    return { ok: false, failures, metrics: null }
  }
  if (!fs.existsSync(assetsDir)) {
    failures.push(`Missing dist/assets directory at ${assetsDir}`)
    return { ok: false, failures, metrics: null }
  }

  const indexHtml = fs.readFileSync(indexHtmlPath, "utf8")
  const entryScripts = new Set()
  const entryStyles = new Set()
  for (const match of indexHtml.matchAll(/(?:src|href)=["']\.?\/?assets\/([^"']+\.js)["']/g)) {
    entryScripts.add(match[1])
  }
  for (const match of indexHtml.matchAll(/href=["']\.?\/?assets\/([^"']+\.css)["']/g)) {
    entryStyles.add(match[1])
  }

  const files = fs.readdirSync(assetsDir)
  const fileSet = new Set(files)
  for (const entry of entryScripts) {
    if (!fileSet.has(entry)) {
      failures.push(`Entry JS referenced by dist/index.html is missing on disk: assets/${entry}`)
    }
  }
  for (const css of entryStyles) {
    if (!fileSet.has(css)) {
      failures.push(`Entry CSS referenced by dist/index.html is missing on disk: assets/${css}`)
    }
  }
  const sourceMapFiles = collectSourceMapFiles(distDir)
  if (sourceMapFiles.length > 0) {
    failures.push(`Production dist/ must not ship sourcemap files: ${sourceMapFiles.slice(0, 5).join(", ")}`)
  }

  let totalJsRaw = 0
  let totalJsGzip = 0
  let totalCssRaw = 0
  let totalCssGzip = 0
  let entryJsGzip = 0
  let largestJsChunk = { name: "", rawKiB: 0, gzipKiB: 0 }
  let largestBusinessJsChunk = { name: "", rawKiB: 0, gzipKiB: 0 }
  let largestStaticAsset = { name: "", rawKiB: 0 }
  let jsCount = 0
  let cssCount = 0
  let staticAssetCount = 0
  const sourceMapDirectiveLeaks = []

  for (const name of files) {
    const full = path.join(assetsDir, name)
    if (!fs.statSync(full).isFile()) continue
    if (name.endsWith(".js")) {
      const buf = fs.readFileSync(full)
      const gz = gzipSizeBytes(buf)
      jsCount += 1
      totalJsRaw += buf.byteLength
      totalJsGzip += gz
      if (entryScripts.has(name)) {
        entryJsGzip += gz
      }
      if (gz > largestJsChunk.gzipKiB * 1024) {
        largestJsChunk = { name, rawKiB: toKiB(buf.byteLength), gzipKiB: toKiB(gz) }
      }
      if (!VENDOR_CHUNK_RE.test(name) && gz > largestBusinessJsChunk.gzipKiB * 1024) {
        largestBusinessJsChunk = { name, rawKiB: toKiB(buf.byteLength), gzipKiB: toKiB(gz) }
      }
      if (SOURCEMAP_DIRECTIVE_RE.test(buf.toString("utf8"))) {
        sourceMapDirectiveLeaks.push(name)
      }
    } else if (name.endsWith(".css")) {
      const buf = fs.readFileSync(full)
      const gz = gzipSizeBytes(buf)
      cssCount += 1
      totalCssRaw += buf.byteLength
      totalCssGzip += gz
      if (SOURCEMAP_DIRECTIVE_RE.test(buf.toString("utf8"))) {
        sourceMapDirectiveLeaks.push(name)
      }
    } else if (!name.endsWith(".map")) {
      const size = fs.statSync(full).size
      staticAssetCount += 1
      if (size > largestStaticAsset.rawKiB * 1024) {
        largestStaticAsset = { name, rawKiB: toKiB(size) }
      }
    }
  }

  const metrics = {
    jsCount,
    cssCount,
    staticAssetCount,
    entryScripts: Array.from(entryScripts).sort(),
    entryJsGzipKiB: toKiB(entryJsGzip),
    largestJsChunk,
    largestBusinessJsChunk,
    largestStaticAsset,
    totalJsRawKiB: toKiB(totalJsRaw),
    totalJsGzipKiB: toKiB(totalJsGzip),
    totalCssRawKiB: toKiB(totalCssRaw),
    totalCssGzipKiB: toKiB(totalCssGzip),
    sourceMapFiles,
    sourceMapDirectiveLeaks,
  }

  const effMaxBizJs = budget.maxBusinessJsChunkGzipKiB ?? DEFAULT_BUNDLE_BUDGET.maxBusinessJsChunkGzipKiB
  const effMaxStatic = budget.maxStaticAssetKiB ?? DEFAULT_BUNDLE_BUDGET.maxStaticAssetKiB

  if (entryScripts.size === 0) {
    failures.push("No entry JS scripts referenced in dist/index.html (fail-closed)")
  }
  if (jsCount === 0) {
    failures.push("No JS chunks found under dist/assets")
  }
  if (sourceMapDirectiveLeaks.length > 0) {
    failures.push(`Production assets contain sourceMappingURL directives: ${sourceMapDirectiveLeaks.slice(0, 5).join(", ")}`)
  }
  if (metrics.entryJsGzipKiB > budget.maxEntryJsGzipKiB) {
    failures.push(
      `Entry JS gzip ${metrics.entryJsGzipKiB} KiB exceeds ceiling ${budget.maxEntryJsGzipKiB} KiB`,
    )
  }
  if (metrics.largestJsChunk.gzipKiB > budget.maxSingleJsChunkGzipKiB) {
    failures.push(
      `Largest JS chunk ${metrics.largestJsChunk.name} (${metrics.largestJsChunk.gzipKiB} KiB gzip) exceeds ceiling ${budget.maxSingleJsChunkGzipKiB} KiB`,
    )
  }
  if (metrics.largestBusinessJsChunk.gzipKiB > effMaxBizJs) {
    failures.push(
      `Largest business JS chunk ${metrics.largestBusinessJsChunk.name} (${metrics.largestBusinessJsChunk.gzipKiB} KiB gzip) exceeds ceiling ${effMaxBizJs} KiB`,
    )
  }
  if (metrics.totalJsGzipKiB > budget.maxTotalJsGzipKiB) {
    failures.push(
      `Total JS gzip ${metrics.totalJsGzipKiB} KiB exceeds ceiling ${budget.maxTotalJsGzipKiB} KiB`,
    )
  }
  if (metrics.totalCssGzipKiB > budget.maxTotalCssGzipKiB) {
    failures.push(
      `Total CSS gzip ${metrics.totalCssGzipKiB} KiB exceeds ceiling ${budget.maxTotalCssGzipKiB} KiB`,
    )
  }
  if (metrics.largestStaticAsset.rawKiB > effMaxStatic) {
    failures.push(
      `Largest static asset ${metrics.largestStaticAsset.name} (${metrics.largestStaticAsset.rawKiB} KiB) exceeds ceiling ${effMaxStatic} KiB`,
    )
  }

  return { ok: failures.length === 0, failures, metrics }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const jsonMode = process.argv.includes("--json")
  const result = evaluateBundleBudget()
  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2))
  } else if (result.ok) {
    const m = result.metrics
    console.log(
      `bundle-budget OK: entryJs=${m.entryJsGzipKiB}KiB gzip (<= ${DEFAULT_BUNDLE_BUDGET.maxEntryJsGzipKiB}), ` +
        `largestBiz=${m.largestBusinessJsChunk.name}:${m.largestBusinessJsChunk.gzipKiB}KiB (<= ${DEFAULT_BUNDLE_BUDGET.maxBusinessJsChunkGzipKiB}), ` +
        `largestAll=${m.largestJsChunk.name}:${m.largestJsChunk.gzipKiB}KiB (<= ${DEFAULT_BUNDLE_BUDGET.maxSingleJsChunkGzipKiB}), ` +
        `largestStatic=${m.largestStaticAsset.name || "none"}:${m.largestStaticAsset.rawKiB}KiB (<= ${DEFAULT_BUNDLE_BUDGET.maxStaticAssetKiB}), ` +
        `totalJs=${m.totalJsGzipKiB}KiB/${m.jsCount} chunks (<= ${DEFAULT_BUNDLE_BUDGET.maxTotalJsGzipKiB}), ` +
        `totalCss=${m.totalCssGzipKiB}KiB (<= ${DEFAULT_BUNDLE_BUDGET.maxTotalCssGzipKiB}), maps=0`,
    )
  } else {
    console.error("bundle-budget FAILED:")
    for (const f of result.failures) {
      console.error(`  - ${f}`)
    }
    if (result.metrics) {
      console.error("Metrics:", JSON.stringify(result.metrics))
    }
  }
  process.exit(result.ok ? 0 : 1)
}
