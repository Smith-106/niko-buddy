#!/usr/bin/env node
/**
 * ab-prepare-evidence.mjs — Track C-Cont 确定性盲化与多臂配对材料生成
 *
 * 输出（写入 --out-dir）：
 *   evidence-pool.json   — 随机化盲测文本池（零 arm/bookId/真值元数据泄漏）
 *   secret-mapping.json  — 仅协调者持有的 id -> { bookId, chapterIndex, arm, filename }
 *   pair-index.json      — 多臂配对索引（{ pairKey, bookId, chapterIndex, comparison, armA, armB, idA, idB, labelA, labelB }）
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  ensureTsHooksRegistered,
  isDirectCliRun,
  mulberry32,
  parseUint32,
  readJsonlSmart,
  readTextSmart,
  shuffleWithRng,
  writeCliError,
} from "./track-c-cont-lib.mjs"

ensureTsHooksRegistered()
const { assertBlindInputsLeakFree } = await import("../src/lib/novel/pipeline/continuation-training.ts")

export { mulberry32, shuffleWithRng }

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_ARMS_DIR = resolve(SCRIPT_DIR, "..", "docs", "p6", "ab-evidence", "arms")
const DEFAULT_OUT_DIR = resolve(SCRIPT_DIR, "..", "docs", "p6", "ab-evidence")
const DEFAULT_SEED = 20261204

const PRIMARY_FILE_RE = /^(?<bookId>[a-z0-9-]+)-ch(?<chapter>\d+)-(?<arm>[a-z0-9_-]+)\.md$/
const FALLBACK_CH_RE = /^(?<bookId>[a-zA-Z0-9._-]+)-ch(?<chapter>\d+)-(?<arm>[a-zA-Z0-9_-]+)\.md$/
const LEGACY_CHAPTER_RE = /^(?<bookId>[a-zA-Z0-9._-]+)-chapter-(?<chapter>\d+)-(?<arm>[a-zA-Z0-9_-]+)\.md$/
const FORBIDDEN_EVIDENCE_KEYS = [
  "arm",
  "filename",
  "bookId",
  "chapterIndex",
  "chapterNumber",
  "heldOutSuffix",
  "totalChars",
  "splitRatio",
  "prompt",
  "systemPrompt",
  "model",
]

export function usage() {
  return `ab-prepare-evidence.mjs — Track C-Cont deterministic blinding & multi-arm pairing

Usage:
  node scripts/ab-prepare-evidence.mjs [options]

Options:
  --arms-dir <dir>         Directory of <bookId>-ch<N>-<arm>.md files (default: docs/p6/ab-evidence/arms)
  --out-dir <dir>          Output directory (default: docs/p6/ab-evidence)
  --arms <list>            Comma-separated arm filter (e.g. arm0_bare_llm,arm1_pre_retrofit,arm2_post_retrofit)
  --pairs <list>           Comma-separated comparisons (e.g. arm2_vs_arm0,arm2_vs_arm1)
  --comparisons <list>     Alias for --pairs
  --seed <uint32>          Deterministic PRNG seed (default: ${DEFAULT_SEED})
  --continuation-mode      Strip prompt/arm metadata headers while keeping full chapter continuation window
  --sealed-truth <jsonl>   Optional sealed-ground-truth.jsonl to run cross-check via assertBlindInputsLeakFree
  --strict                 Fail if any chapter is missing an arm required by --pairs
  --help, -h               Show this help message and exit 0`
}

export function parseCliArgs(argv) {
  const args = {
    armsDir: DEFAULT_ARMS_DIR,
    outDir: DEFAULT_OUT_DIR,
    arms: null,
    pairs: null,
    seed: DEFAULT_SEED,
    continuationMode: false,
    sealedTruth: null,
    strict: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--help" || token === "-h") {
      args.help = true
    } else if (token === "--arms-dir") {
      const next = argv[++i]
      if (!next) throw new Error("--arms-dir requires a path")
      args.armsDir = resolve(process.cwd(), next)
    } else if (token === "--out-dir") {
      const next = argv[++i]
      if (!next) throw new Error("--out-dir requires a path")
      args.outDir = resolve(process.cwd(), next)
    } else if (token === "--arms") {
      const next = argv[++i]
      if (!next) throw new Error("--arms requires a comma-separated list")
      args.arms = next.split(",").map((s) => s.trim()).filter(Boolean)
    } else if (token === "--pairs" || token === "--comparisons") {
      const next = argv[++i]
      if (!next) throw new Error(`${token} requires a comma-separated list`)
      args.pairs = next.split(",").map((s) => s.trim()).filter(Boolean)
    } else if (token === "--seed") {
      args.seed = parseUint32(argv[++i], "--seed")
    } else if (token === "--continuation-mode") {
      args.continuationMode = true
    } else if (token.startsWith("--continuation-mode=")) {
      args.continuationMode = token.split("=")[1] !== "false"
    } else if (token === "--sealed-truth") {
      const next = argv[++i]
      if (!next) throw new Error("--sealed-truth requires a path")
      args.sealedTruth = resolve(process.cwd(), next)
    } else if (token === "--strict") {
      args.strict = true
    } else {
      throw new Error(`unknown argument: ${token}`)
    }
  }
  return args
}

export function parseArmFilename(filename) {
  const match =
    filename.match(PRIMARY_FILE_RE)
    ?? filename.match(FALLBACK_CH_RE)
    ?? filename.match(LEGACY_CHAPTER_RE)
  if (!match || !match.groups) {
    throw new Error(`无法解析文件名: ${filename}`)
  }
  const chapterIndex = Number.parseInt(match.groups.chapter, 10)
  if (!Number.isFinite(chapterIndex) || chapterIndex < 0) {
    throw new Error(`文件名章号非法: ${filename}`)
  }
  return {
    bookId: match.groups.bookId,
    chapterIndex,
    arm: match.groups.arm,
  }
}

export function extractSanitizedBlindText(rawContent, arm, options = {}) {
  let content = rawContent.replace(/^\uFEFF/, "")
  content = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
  content = content.replace(/^(?:\s*<!--[\s\S]*?-->\s*)+/, "")

  if (
    !options.continuationMode &&
    (arm === "premium" || content.includes("## 最终文本（供评审使用）") || content.includes("### 修订② → 最终稿 V3"))
  ) {
    const finalMarker = "## 最终文本（供评审使用）"
    const idx = content.indexOf(finalMarker)
    if (idx !== -1) {
      const after = content.slice(idx + finalMarker.length).trim()
      return after.replace(/^#+\s*.*\r?\n?/, "").replace(/<!--[\s\S]*?-->\s*$/g, "").trim()
    }
    const altMarker = "### 修订② → 最终稿 V3"
    const altIdx = content.indexOf(altMarker)
    if (altIdx !== -1) {
      const after = content.slice(altIdx + altMarker.length).trim()
      return after.replace(/^#+\s*.*\r?\n?/, "").replace(/<!--[\s\S]*?-->\s*$/g, "").trim()
    }
  }

  let lines = content.split(/\r?\n/)
  if (lines.length > 0 && lines[0].startsWith("# ")) {
    lines = lines.slice(1)
  }
  while (lines.length > 0 && lines[0].trim() === "") {
    lines = lines.slice(1)
  }
  if (options.continuationMode) {
    while (
      lines.length > 0
      && /^(?:bookId|book|chapter|chapterNumber|caseId|arm|model|prompt|systemPrompt|targetCharsBand|targetLengthHintChars)\s*:/i.test(lines[0].trim())
    ) {
      lines = lines.slice(1)
    }
    while (lines.length > 0 && lines[0].trim() === "") {
      lines = lines.slice(1)
    }
  }
  return lines.join("\n").replace(/<!--[\s\S]*?-->\s*$/g, "").trim()
}

function resolveArmToken(token, availableArms) {
  if (availableArms.includes(token)) return token
  const prefixMatches = availableArms.filter((a) => a.startsWith(`${token}_`) || a.startsWith(`${token}-`))
  if (prefixMatches.length === 1) return prefixMatches[0]
  if (prefixMatches.length > 1) {
    throw new Error(`比较臂 "${token}" 存在歧义匹配: ${prefixMatches.join(", ")}`)
  }
  throw new Error(`比较臂 "${token}" 不存在于可用臂列表中: [${availableArms.join(", ")}]`)
}

function resolveComparisonSpecs(requestedPairs, availableArms) {
  if (requestedPairs && requestedPairs.length > 0) {
    return requestedPairs.map((spec) => {
      const parts = spec.split("_vs_")
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw new Error(`非法 --pairs 格式 "${spec}"，期望形如 arm2_vs_arm0`)
      }
      const armA = resolveArmToken(parts[0], availableArms)
      const armB = resolveArmToken(parts[1], availableArms)
      if (armA === armB) {
        throw new Error(`配对 "${spec}" 两端解析为同一臂: ${armA}`)
      }
      return { comparison: spec, armA, armB }
    })
  }
  if (availableArms.length < 2) {
    throw new Error(`至少需要 2 个臂才能构建盲测配对，当前仅有: [${availableArms.join(", ")}]`)
  }
  if (availableArms.length === 2 && availableArms.includes("baseline") && availableArms.includes("premium")) {
    return [{ comparison: "premium_vs_baseline", armA: "premium", armB: "baseline" }]
  }
  const sorted = [...availableArms].sort((a, b) => b.localeCompare(a))
  const specs = []
  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      const armA = sorted[i]
      const armB = sorted[j]
      specs.push({ comparison: `${armA}_vs_${armB}`, armA, armB })
    }
  }
  return specs
}

function readSealedHoldoutsIfProvided(sealedTruthPath) {
  if (!sealedTruthPath) return []
  return readJsonlSmart(sealedTruthPath, "--sealed-truth")
}

function assertBlindPoolClean(evidencePool, sealedHoldouts, shuffledPoolItems = [], hasSealedTruth = false) {
  for (let i = 0; i < evidencePool.length; i += 1) {
    const item = evidencePool[i]
    for (const key of FORBIDDEN_EVIDENCE_KEYS) {
      if (key in item) {
        throw new Error(`evidence-pool 第 ${i + 1} 条泄漏禁止字段 "${key}"`)
      }
    }
  }
  let alignedHoldouts = []
  if (hasSealedTruth || sealedHoldouts.length > 0) {
    if (sealedHoldouts.length === 0) {
      throw new Error("--sealed-truth 文件为空，无法执行防泄漏对齐校验")
    }
    const holdoutByChKey = new Map()
    const holdoutByCaseId = new Map()
    for (const h of sealedHoldouts) {
      const ch = h?.chapterNumber ?? h?.chapterIndex
      if (h?.bookId !== undefined && ch !== undefined && ch !== null) {
        holdoutByChKey.set(`${h.bookId}:${ch}`, h)
      }
      if (typeof h?.caseId === "string" && h.caseId.trim()) {
        holdoutByCaseId.set(h.caseId.trim(), h)
      }
    }
    alignedHoldouts = shuffledPoolItems.map((item, idx) => {
      const chKey = `${item.bookId}:${item.chapterIndex}`
      const pad3 = String(item.chapterIndex).padStart(3, "0")
      const matched =
        holdoutByChKey.get(chKey) ??
        (item.caseId ? holdoutByCaseId.get(item.caseId) : undefined) ??
        holdoutByCaseId.get(`${item.bookId}-ch${pad3}`) ??
        holdoutByCaseId.get(`${item.bookId}-ch${item.chapterIndex}`)
      if (!matched) {
        throw new Error(
          `--sealed-truth 缺少盲测样本第 ${idx + 1} 条 (${item.bookId}:ch${item.chapterIndex}, arm=${item.arm}) 对应的封存真值`,
        )
      }
      return matched
    })
  }
  assertBlindInputsLeakFree(evidencePool, alignedHoldouts)
}

export function prepareEvidence(options = {}) {
  const armsDir = options.armsDir ?? DEFAULT_ARMS_DIR
  const outDir = options.outDir ?? DEFAULT_OUT_DIR
  const seed = (options.seed ?? DEFAULT_SEED) >>> 0
  const continuationMode = Boolean(options.continuationMode)

  if (!existsSync(armsDir)) {
    throw new Error(`--arms-dir 目录不存在: ${armsDir}`)
  }

  const mdFiles = readdirSync(armsDir).filter((f) => f.endsWith(".md")).sort()
  if (mdFiles.length === 0) {
    throw new Error(`--arms-dir 中未找到 .md 文件: ${armsDir}`)
  }

  const armFilter = options.arms ? new Set(options.arms) : null
  const byChapter = new Map()
  const discoveredArms = new Set()

  for (const filename of mdFiles) {
    const parsed = parseArmFilename(filename)
    if (armFilter && !armFilter.has(parsed.arm)) continue
    const filepath = join(armsDir, filename)
    const { text: raw } = readTextSmart(filepath)
    const text = extractSanitizedBlindText(raw, parsed.arm, { continuationMode })
    if (!text) {
      throw new Error(`提取正文为空: ${filename}`)
    }
    discoveredArms.add(parsed.arm)
    const chKey = `${parsed.bookId}:${parsed.chapterIndex}`
    let entry = byChapter.get(chKey)
    if (!entry) {
      entry = { bookId: parsed.bookId, chapterIndex: parsed.chapterIndex, arms: new Map() }
      byChapter.set(chKey, entry)
    }
    if (entry.arms.has(parsed.arm)) {
      throw new Error(`章节 ${chKey} 存在重复臂文件: ${parsed.arm} (${filename})`)
    }
    entry.arms.set(parsed.arm, {
      id: null,
      bookId: parsed.bookId,
      chapterIndex: parsed.chapterIndex,
      arm: parsed.arm,
      text,
      filename,
    })
  }

  const availableArms = [...discoveredArms].sort()
  const comparisonSpecs = resolveComparisonSpecs(options.pairs, availableArms)

  const sortedChapters = [...byChapter.values()].sort((a, b) =>
    a.bookId !== b.bookId ? a.bookId.localeCompare(b.bookId) : a.chapterIndex - b.chapterIndex,
  )

  const activeItems = []
  const pairedChapterSpecs = []
  for (const ch of sortedChapters) {
    for (const spec of comparisonSpecs) {
      const recA = ch.arms.get(spec.armA)
      const recB = ch.arms.get(spec.armB)
      if (!recA || !recB) {
        const msg = `章节 ${ch.bookId}-ch${ch.chapterIndex} 缺少配对 ${spec.comparison} 所需臂 (${spec.armA}=${Boolean(recA)}, ${spec.armB}=${Boolean(recB)})`
        if (options.strict) throw new Error(msg)
        process.stderr.write(`[ab-prepare-evidence] WARN: ${msg}\n`)
        continue
      }
      pairedChapterSpecs.push({ ch, spec, recA, recB })
    }
  }

  if (pairedChapterSpecs.length === 0) {
    throw new Error("未构建出任何有效盲测配对，请检查 --arms / --pairs 与输入文件")
  }

  const usedKeySet = new Set()
  for (const entry of pairedChapterSpecs) {
    for (const rec of [entry.recA, entry.recB]) {
      const uniq = `${rec.bookId}:${rec.chapterIndex}:${rec.arm}`
      if (!usedKeySet.has(uniq)) {
        usedKeySet.add(uniq)
        activeItems.push(rec)
      }
    }
  }

  const rng = mulberry32(seed)
  const idPad = Math.max(4, String(activeItems.length).length)
  const shuffledForIds = shuffleWithRng(activeItems, rng)
  for (let i = 0; i < shuffledForIds.length; i += 1) {
    shuffledForIds[i].id = `S${String(i + 1).padStart(idPad, "0")}`
  }

  const pairIndex = pairedChapterSpecs.map(({ ch, spec, recA, recB }) => {
    const swapLabels = rng() < 0.5
    const labelA = swapLabels ? recB.id : recA.id
    const labelB = swapLabels ? recA.id : recB.id
    return {
      pairKey: `${ch.bookId}:ch${ch.chapterIndex}:${spec.comparison}`,
      bookId: ch.bookId,
      chapterIndex: ch.chapterIndex,
      comparison: spec.comparison,
      armA: spec.armA,
      armB: spec.armB,
      idA: recA.id,
      idB: recB.id,
      labelA,
      labelB,
    }
  })

  const shuffledPoolItems = shuffleWithRng(activeItems, rng)
  const evidencePool = shuffledPoolItems.map((item) => ({
    id: item.id,
    text: item.text,
    charCount: item.text.length,
  }))
  const secretMapping = shuffledPoolItems.map((item) => ({
    id: item.id,
    bookId: item.bookId,
    chapterIndex: item.chapterIndex,
    arm: item.arm,
    filename: item.filename,
  }))

  const sealedHoldouts = readSealedHoldoutsIfProvided(options.sealedTruth)
  assertBlindPoolClean(evidencePool, sealedHoldouts, shuffledPoolItems, Boolean(options.sealedTruth))

  const uniqueIds = new Set(activeItems.map((i) => i.id))
  if (uniqueIds.size !== activeItems.length) {
    throw new Error("内部错误: 盲测 ID 存在重复")
  }
  for (const p of pairIndex) {
    if (p.idA === p.idB || p.labelA === p.labelB) {
      throw new Error(`内部错误: 配对 ${p.pairKey} 存在相同 ID`)
    }
  }

  mkdirSync(outDir, { recursive: true })
  writeFileSync(
    join(outDir, "evidence-pool.json"),
    JSON.stringify(
      {
        meta: {
          totalItems: evidencePool.length,
          shuffleSeed: seed,
          seed,
          continuationMode,
        },
        items: evidencePool,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  )
  writeFileSync(
    join(outDir, "secret-mapping.json"),
    JSON.stringify(
      {
        meta: {
          generatedAt: new Date().toISOString(),
          seed,
          totalItems: secretMapping.length,
        },
        items: secretMapping,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  )
  writeFileSync(
    join(outDir, "pair-index.json"),
    JSON.stringify(
      {
        meta: {
          totalPairs: pairIndex.length,
          seed,
          arms: availableArms,
          comparisons: comparisonSpecs.map((s) => s.comparison),
        },
        pairs: pairIndex,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  )

  return {
    outDir,
    seed,
    arms: availableArms,
    comparisons: comparisonSpecs.map((s) => s.comparison),
    totalItems: evidencePool.length,
    totalPairs: pairIndex.length,
  }
}

function main() {
  let args
  try {
    args = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    writeCliError("ab-prepare-evidence", err, usage())
    process.exit(1)
  }
  if (args.help) {
    process.stdout.write(`${usage()}\n`)
    process.exit(0)
  }
  try {
    const summary = prepareEvidence(args)
    process.stdout.write(`=== 盲评材料准备完成 (seed=${summary.seed}) ===\n`)
    process.stdout.write(`总样本数: ${summary.totalItems} | 臂: ${summary.arms.join(", ")}\n`)
    process.stdout.write(`总配对数: ${summary.totalPairs} | 对比组: ${summary.comparisons.join(", ")}\n`)
    process.stdout.write(`输出目录: ${summary.outDir}\n`)
  } catch (err) {
    writeCliError("ab-prepare-evidence", err)
    process.exit(1)
  }
}

if (isDirectCliRun(import.meta.url)) {
  main()
}
