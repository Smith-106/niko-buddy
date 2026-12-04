#!/usr/bin/env node
/**
 * ab-prepare-judge-pool.mjs — Track C-Cont 多判官全文窗与 AB/BA 双向换位盲评池生成器
 *
 * 为每位判官生成：
 *   1. judge-{N}-pool.json  — 全章全文窗随机化文本 + 六维评分槽 + p0ConsistencyFailed 槽位
 *   2. judge-{N}-pairs.json — 正序(forward)/换位(swapped)配对槽（{ index, slotId, pairKey, comparison, direction, textA_id, textB_id, preference: null }）
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  isDirectCliRun,
  mulberry32,
  parseUint32,
  readJsonSmartStrict,
  shuffleWithRng,
  writeCliError,
} from "./track-c-cont-lib.mjs"

export { mulberry32, shuffleWithRng }

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_EVIDENCE_DIR = resolve(SCRIPT_DIR, "..", "docs", "p6", "ab-evidence")
const DEFAULT_SEED = 20261204
const DEFAULT_JUDGES = 3

const SIX_DIMS = ["thrill", "arc_consistency", "hook_strength", "salient_detail", "rhythm", "immersion"]
const DIM_LABELS = {
  thrill: "爽点闭环（情节推进是否爽快、冲突解决是否令人满足）",
  arc_consistency: "弧光一致（人物动机与行为是否一致、弧光推进是否合理）",
  hook_strength: "钩子强度（章末悬念是否有力、是否驱动阅读欲望）",
  salient_detail: "显著细节（描写是否具体、有画面感、避免泛化）",
  rhythm: "节奏张弛（叙事节奏是否张弛有度、快慢交替合理）",
  immersion: "文笔沉浸（语言是否流畅优美、能否让读者沉浸其中）",
}

export function usage() {
  return `ab-prepare-judge-pool.mjs — Generate multi-judge full-window & AB/BA swapped pools

Usage:
  node scripts/ab-prepare-judge-pool.mjs [options]

Options:
  --evidence-dir <dir>   Evidence directory with evidence-pool.json & pair-index.json
  --judges-dir <dir>     Output directory for judge-{N}-{pool,pairs}.json (default: <evidence-dir>/judges)
  --judges <N>           Number of judges >= 1 (default: ${DEFAULT_JUDGES})
  --swap-pairs           Generate bidirectional forward + swapped pair slots per pair
  --full-window          Preserve complete chapter text without truncation (enabled by default)
  --seed <uint32>        Deterministic PRNG seed (default: ${DEFAULT_SEED})
  --help, -h             Show this help message and exit 0`
}

function parseUint(raw, flagName, minVal = 0, maxVal = 0xffffffff) {
  if (!/^\d+$/.test(String(raw ?? "").trim())) {
    throw new Error(`${flagName} requires an integer, got: ${String(raw)}`)
  }
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num < minVal || num > maxVal) {
    throw new Error(`${flagName} out of range [${minVal}, ${maxVal}]: ${String(raw)}`)
  }
  return num
}

export function parseCliArgs(argv) {
  const args = {
    evidenceDir: DEFAULT_EVIDENCE_DIR,
    judgesDir: null,
    judges: DEFAULT_JUDGES,
    swapPairs: false,
    fullWindow: true,
    seed: DEFAULT_SEED,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === "--help" || token === "-h") {
      args.help = true
    } else if (token === "--evidence-dir") {
      const next = argv[++i]
      if (!next) throw new Error("--evidence-dir requires a path")
      args.evidenceDir = resolve(process.cwd(), next)
    } else if (token === "--judges-dir") {
      const next = argv[++i]
      if (!next) throw new Error("--judges-dir requires a path")
      args.judgesDir = resolve(process.cwd(), next)
    } else if (token === "--judges") {
      args.judges = parseUint(argv[++i], "--judges", 1, 100)
    } else if (token === "--swap-pairs") {
      const peek = argv[i + 1]
      if (peek === "true" || peek === "false") {
        args.swapPairs = peek === "true"
        i += 1
      } else {
        args.swapPairs = true
      }
    } else if (token.startsWith("--swap-pairs=")) {
      args.swapPairs = token.split("=")[1] !== "false"
    } else if (token === "--no-swap-pairs") {
      args.swapPairs = false
    } else if (token === "--full-window") {
      const peek = argv[i + 1]
      if (peek === "true" || peek === "false") {
        if (peek === "false") throw new Error("--full-window=false is prohibited by Track C-Cont full-window policy")
        args.fullWindow = true
        i += 1
      } else {
        args.fullWindow = true
      }
    } else if (token === "--seed") {
      args.seed = parseUint32(argv[++i], "--seed")
    } else {
      throw new Error(`unknown argument: ${token}`)
    }
  }
  if (!args.judgesDir) {
    args.judgesDir = join(args.evidenceDir, "judges")
  }
  return args
}

function buildPairSlots(pairs, swapPairs) {
  const slots = []
  for (const p of pairs) {
    if (!p.labelA || !p.labelB) {
      throw new Error(`pair-index 缺少 labelA/labelB: ${JSON.stringify(p)}`)
    }
    const comparison =
      p.comparison
      ?? (p.armA && p.armB ? `${p.armA}_vs_${p.armB}` : "premium_vs_baseline")
    const pairKey = p.pairKey ?? `${p.bookId}:ch${p.chapterIndex}:${comparison}`
    slots.push({
      slotId: `${pairKey}::forward`,
      pairKey,
      comparison,
      direction: "forward",
      textA_id: p.labelA,
      textB_id: p.labelB,
      preference: null,
    })
    if (swapPairs) {
      slots.push({
        slotId: `${pairKey}::swapped`,
        pairKey,
        comparison,
        direction: "swapped",
        textA_id: p.labelB,
        textB_id: p.labelA,
        preference: null,
      })
    }
  }
  return slots
}

export function prepareJudgePools(options = {}) {
  const evidenceDir = options.evidenceDir ?? DEFAULT_EVIDENCE_DIR
  const judgesDir = options.judgesDir ?? join(evidenceDir, "judges")
  const judges = options.judges ?? DEFAULT_JUDGES
  const swapPairs = Boolean(options.swapPairs)
  const seed = (options.seed ?? DEFAULT_SEED) >>> 0

  const poolDoc = readJsonSmartStrict(join(evidenceDir, "evidence-pool.json"), "evidence-pool.json")
  const pairDoc = readJsonSmartStrict(join(evidenceDir, "pair-index.json"), "pair-index.json")

  const poolItems = Array.isArray(poolDoc) ? poolDoc : poolDoc.items
  const pairs = Array.isArray(pairDoc) ? pairDoc : pairDoc.pairs
  if (!Array.isArray(poolItems) || poolItems.length === 0) {
    throw new Error("evidence-pool.json items 为空")
  }
  if (!Array.isArray(pairs) || pairs.length === 0) {
    throw new Error("pair-index.json pairs 为空")
  }

  const poolIds = new Set()
  for (const item of poolItems) {
    if (!item || typeof item.id !== "string" || typeof item.text !== "string" || item.text.trim().length === 0) {
      throw new Error(`evidence-pool 存在无效或空文本记录: ${JSON.stringify(item?.id)}`)
    }
    poolIds.add(item.id)
  }
  for (const p of pairs) {
    if (!poolIds.has(p.labelA) || !poolIds.has(p.labelB)) {
      throw new Error(`pair-index 引用了不存在的盲测 ID: labelA=${p.labelA}, labelB=${p.labelB}`)
    }
  }

  mkdirSync(judgesDir, { recursive: true })
  const basePairSlots = buildPairSlots(pairs, swapPairs)
  const summaries = []

  for (let judgeIdx = 1; judgeIdx <= judges; judgeIdx += 1) {
    const judgeSeed = (seed + Math.imul(judgeIdx, 0x9e3779b1)) >>> 0
    const itemRng = mulberry32(judgeSeed)
    const pairRng = mulberry32((judgeSeed ^ 0x85ebca6b) >>> 0)

    const shuffledItems = shuffleWithRng(poolItems, itemRng)
    const scoreSlots = shuffledItems.map((item, idx) => ({
      index: idx + 1,
      id: item.id,
      text: item.text,
      p0ConsistencyFailed: null,
      scores: {
        thrill: null,
        arc_consistency: null,
        hook_strength: null,
        salient_detail: null,
        rhythm: null,
        immersion: null,
        overall: null,
      },
    }))

    const shuffledPairs = shuffleWithRng(basePairSlots, pairRng).map((slot, idx) => ({
      index: idx + 1,
      slotId: slot.slotId,
      pairKey: slot.pairKey,
      comparison: slot.comparison,
      direction: slot.direction,
      textA_id: slot.textA_id,
      textB_id: slot.textB_id,
      preference: null,
    }))

    writeFileSync(
      join(judgesDir, `judge-${judgeIdx}-pool.json`),
      JSON.stringify(
        {
          meta: {
            judgeId: `J${judgeIdx}`,
            totalItems: scoreSlots.length,
            fullWindow: true,
            seed: judgeSeed,
            sixDimensions: SIX_DIMS,
            dimLabels: DIM_LABELS,
            p0Field: "p0ConsistencyFailed",
            instruction:
              "请完整阅读全章全文窗后按六维评分 0-10（整数或一位小数），给出 overall 分与 p0ConsistencyFailed 标记。先整体阅读文本，再逐维评分。",
          },
          items: scoreSlots,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    )

    writeFileSync(
      join(judgesDir, `judge-${judgeIdx}-pairs.json`),
      JSON.stringify(
        {
          meta: {
            judgeId: `J${judgeIdx}`,
            totalPairs: shuffledPairs.length,
            swapPairs,
            seed: judgeSeed,
            instruction:
              "请对每个槽位比较 textA_id 与 textB_id 的质量，填写 preference（'A' | 'B' | 'tie'），并原样保留 slotId / pairKey / comparison / direction / textA_id / textB_id。",
          },
          pairs: shuffledPairs,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    )

    summaries.push({
      judgeId: `J${judgeIdx}`,
      scoreItems: scoreSlots.length,
      pairSlots: shuffledPairs.length,
    })
  }

  return { judgesDir, judges, swapPairs, fullWindow: true, seed, summaries }
}

function main() {
  let args
  try {
    args = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    writeCliError("ab-prepare-judge-pool", err, usage())
    process.exit(1)
  }
  if (args.help) {
    process.stdout.write(`${usage()}\n`)
    process.exit(0)
  }
  try {
    const result = prepareJudgePools(args)
    for (const s of result.summaries) {
      process.stdout.write(`${s.judgeId}: ${s.scoreItems} 全文窗评分项 + ${s.pairSlots} 配对槽已生成 (swapPairs=${result.swapPairs})\n`)
    }
    process.stdout.write(`盲评材料准备完成 -> ${result.judgesDir}\n`)
  } catch (err) {
    writeCliError("ab-prepare-judge-pool", err)
    process.exit(1)
  }
}

if (isDirectCliRun(import.meta.url)) {
  main()
}
