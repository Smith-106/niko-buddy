#!/usr/bin/env node
/**
 * ab-score-aggregate.mjs — Track C-Cont 多判官盲测统计聚合与 P0 > P1 > P2 一票否决引擎
 *
 * 输出 schema: track-c-cont-aggregate/1.0
 * 约束：
 *   - productHardGate 恒为 false（P0 违例通过 p0ConsistencyGate 与对局判负执行）；
 *   - 遇 NaN/非有限分数/缺失偏好/缺失 slotId/pairKey/映射 ID 一律 fail-closed (exit 1)；
 *   - 使用确定性 mulberry32(seed) 进行 10,000 次 Bootstrap 95% CI 重采样；
 *   - 直引 ../eval-harness/novel-eval/multi-scorer.ts 完成人工真值校准。
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  buildSecretItemLookup,
  ensureTsHooksRegistered,
  isDirectCliRun,
  mulberry32,
  parseUint32,
  readJsonlSmart,
  readJsonSmartStrict,
  resolveTelemetryP0FailedIds,
  round3,
  writeCliError,
} from "./track-c-cont-lib.mjs"

export { mulberry32 }

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_EVIDENCE_DIR = resolve(SCRIPT_DIR, "..", "docs", "p6", "ab-evidence")
const DEFAULT_SEED = 20261204
const SIX_DIMS = ["thrill", "arc_consistency", "hook_strength", "salient_detail", "rhythm", "immersion"]
const BOOTSTRAP_RESAMPLES = 10000
const WILSON_Z_95 = 1.959963984540054

function hashSeedOffset(label) {
  let h = 2166136261
  for (let i = 0; i < label.length; i += 1) {
    h ^= label.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

export function usage() {
  return `ab-score-aggregate.mjs — Track C-Cont multi-judge statistical aggregation & P0 veto

Usage:
  node scripts/ab-score-aggregate.mjs [options]

Options:
  --evidence-dir <dir>    Evidence directory (secret-mapping.json, pair-index.json, evidence-pool.json)
  --ballots-dir <dir>     Judges/ballots directory (default: <evidence-dir>/judges)
  --telemetry <jsonl>     Optional arm-telemetry.jsonl (default fallback: <evidence-dir>/../arms/arm-telemetry.jsonl)
  --sealed-truth <jsonl>  Optional sealed-ground-truth.jsonl for humanTruthSentenceLengthCV
  --human-truth <json>    Optional human truth JSON/JSONL for multi-scorer calibration
  --target-arm <arm>      Target arm override (default: auto-detect arm2*/premium/first armA)
  --seed <uint32>         Deterministic PRNG seed for 10,000x Bootstrap (default: ${DEFAULT_SEED})
  --json                  Print track-c-cont-aggregate/1.0 JSON report to stdout
  --out <path>            Write JSON report to <path>
  --help, -h              Show this help message and exit 0`
}

export function parseCliArgs(argv) {
  const args = {
    evidenceDir: DEFAULT_EVIDENCE_DIR,
    ballotsDir: null,
    telemetry: null,
    sealedTruth: null,
    humanTruth: null,
    targetArm: null,
    seed: DEFAULT_SEED,
    json: false,
    out: null,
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
    } else if (token === "--ballots-dir") {
      const next = argv[++i]
      if (!next) throw new Error("--ballots-dir requires a path")
      args.ballotsDir = resolve(process.cwd(), next)
    } else if (token === "--telemetry") {
      const next = argv[++i]
      if (!next) throw new Error("--telemetry requires a path")
      args.telemetry = resolve(process.cwd(), next)
    } else if (token === "--sealed-truth") {
      const next = argv[++i]
      if (!next) throw new Error("--sealed-truth requires a path")
      args.sealedTruth = resolve(process.cwd(), next)
    } else if (token === "--human-truth") {
      const next = argv[++i]
      if (!next) throw new Error("--human-truth requires a path")
      args.humanTruth = resolve(process.cwd(), next)
    } else if (token === "--target-arm") {
      const next = argv[++i]
      if (!next) throw new Error("--target-arm requires an arm name")
      args.targetArm = next
    } else if (token === "--seed") {
      args.seed = parseUint32(argv[++i], "--seed")
    } else if (token === "--json") {
      args.json = true
    } else if (token === "--out") {
      const next = argv[++i]
      if (!next) throw new Error("--out requires a path")
      args.out = resolve(process.cwd(), next)
    } else {
      throw new Error(`unknown argument: ${token}`)
    }
  }
  if (!args.ballotsDir) {
    args.ballotsDir = join(args.evidenceDir, "judges")
  }
  return args
}

function requireFiniteNumber(val, context) {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`Fail-closed: ${context} 包含非有限或缺失数值 (${String(val)})`)
  }
  return val
}

function median(arr) {
  if (arr.length === 0) throw new Error("Fail-closed: 无法对空数组计算中位数")
  const sorted = [...arr].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

function mean(arr) {
  if (arr.length === 0) throw new Error("Fail-closed: 无法对空数组计算均值")
  return arr.reduce((s, v) => s + v, 0) / arr.length
}

export function bootstrapCI(values, nResamples = BOOTSTRAP_RESAMPLES, alpha = 0.05, seed = DEFAULT_SEED) {
  if (values.length === 0) throw new Error("Fail-closed: Bootstrap 样本为空")
  const rng = mulberry32(seed)
  const n = values.length
  const medians = new Array(nResamples)
  for (let i = 0; i < nResamples; i += 1) {
    const sample = new Array(n)
    for (let j = 0; j < n; j += 1) {
      sample[j] = values[Math.floor(rng() * n)]
    }
    medians[i] = median(sample)
  }
  medians.sort((a, b) => a - b)
  const lowerIdx = Math.floor((nResamples * alpha) / 2)
  const upperIdx = Math.min(nResamples - 1, Math.floor(nResamples * (1 - alpha / 2)))
  return {
    lower: round3(medians[lowerIdx]),
    upper: round3(medians[upperIdx]),
    median: round3(median(values)),
    nResamples,
  }
}

export function wilsonScoreInterval(wins, total, z = WILSON_Z_95) {
  if (total <= 0) throw new Error("Fail-closed: Wilson 区间样本数必须 > 0")
  const p = Math.max(0, Math.min(1, wins / total))
  const z2 = z * z
  const denom = 1 + z2 / total
  const center = (p + z2 / (2 * total)) / denom
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom
  return [round3(Math.max(0, center - margin)), round3(Math.min(1, center + margin))]
}

export function cohensKappaMulticlass(ratings1, ratings2, categories) {
  const n = ratings1.length
  if (n === 0 || n !== ratings2.length) {
    throw new Error("Fail-closed: Cohen's kappa 评分向量长度不匹配或为空")
  }
  let agreements = 0
  const counts1 = new Map(categories.map((c) => [c, 0]))
  const counts2 = new Map(categories.map((c) => [c, 0]))
  for (let i = 0; i < n; i += 1) {
    const r1 = ratings1[i]
    const r2 = ratings2[i]
    if (!counts1.has(r1) || !counts2.has(r2)) {
      throw new Error(`Fail-closed: kappa 含非法类别 (${String(r1)}, ${String(r2)})`)
    }
    if (r1 === r2) agreements += 1
    counts1.set(r1, counts1.get(r1) + 1)
    counts2.set(r2, counts2.get(r2) + 1)
  }
  const po = agreements / n
  let pe = 0
  for (const c of categories) {
    pe += (counts1.get(c) / n) * (counts2.get(c) / n)
  }
  const kappa = pe === 1 ? 1 : (po - pe) / (1 - pe)
  return { kappa: round3(kappa), po: round3(po), pe: round3(pe), n }
}

export function fleissKappa(subjectCategoriesMatrix, categories) {
  const N = subjectCategoriesMatrix.length
  if (N === 0) throw new Error("Fail-closed: Fleiss' kappa 样本为空")
  const nRaters = subjectCategoriesMatrix[0].length
  if (nRaters < 2) return null
  let sumPi = 0
  const colTotals = new Map(categories.map((c) => [c, 0]))
  for (const row of subjectCategoriesMatrix) {
    if (row.length !== nRaters) {
      throw new Error("Fail-closed: Fleiss' kappa 每条槽位判官数不一致")
    }
    const counts = new Map(categories.map((c) => [c, 0]))
    for (const label of row) {
      if (!counts.has(label)) {
        throw new Error(`Fail-closed: Fleiss' kappa 含非法类别 (${String(label)})`)
      }
      counts.set(label, counts.get(label) + 1)
      colTotals.set(label, colTotals.get(label) + 1)
    }
    let sumSq = 0
    for (const cnt of counts.values()) sumSq += cnt * cnt
    sumPi += (sumSq - nRaters) / (nRaters * (nRaters - 1))
  }
  const pBar = sumPi / N
  let peBar = 0
  for (const totalCnt of colTotals.values()) {
    const pj = totalCnt / (N * nRaters)
    peBar += pj * pj
  }
  const kappa = peBar === 1 ? 1 : (pBar - peBar) / (1 - peBar)
  return round3(kappa)
}

async function loadScoringAnalyzers() {
  ensureTsHooksRegistered()
  const [slopMod, binoMod, multiScorerMod] = await Promise.all([
    import("../src/lib/novel/de-ai/mechanical-slop-core.ts"),
    import("../eval-harness/novel-eval/binoculars-contrast.ts"),
    import("../eval-harness/novel-eval/multi-scorer.ts"),
  ])
  if (typeof binoMod.computeBinocularsContrastMetric !== "function") {
    throw new Error("binoculars-contrast.ts 缺少 computeBinocularsContrastMetric 导出")
  }
  if (typeof multiScorerMod.evaluateMultiScorerDataset !== "function") {
    throw new Error("multi-scorer.ts 缺少 evaluateMultiScorerDataset 导出")
  }
  return {
    splitSentences: slopMod.splitSentences,
    coefficientOfVariation: slopMod.coefficientOfVariation,
    computeContrast: binoMod.computeBinocularsContrastMetric,
    evaluateMultiScorerDataset: multiScorerMod.evaluateMultiScorerDataset,
  }
}

function loadJudgesAndBallots(ballotsDir, idToSecret) {
  if (!existsSync(ballotsDir)) {
    throw new Error(`--ballots-dir 目录不存在: ${ballotsDir}`)
  }
  const files = readdirSync(ballotsDir)
  const scoreMap = new Map()
  const prefMap = new Map()
  for (const f of files) {
    const sm = f.match(/^judge-(\d+)-scores\.json$/)
    if (sm) scoreMap.set(Number(sm[1]), f)
    const pm = f.match(/^judge-(\d+)-preferences\.json$/)
    if (pm) prefMap.set(Number(pm[1]), f)
  }
  const judgeNums = [...new Set([...scoreMap.keys(), ...prefMap.keys()])].sort((a, b) => a - b)
  if (judgeNums.length === 0) {
    throw new Error(`Fail-closed: --ballots-dir 中未找到任何判官评分/偏好文件: ${ballotsDir}`)
  }

  const judges = []
  for (const num of judgeNums) {
    const sf = scoreMap.get(num)
    const pf = prefMap.get(num)
    if (!sf || !pf) {
      throw new Error(`Fail-closed: J${num} 缺少 scores 或 preferences 文件`)
    }
    const scoreDoc = readJsonSmartStrict(join(ballotsDir, sf), sf)
    const prefDoc = readJsonSmartStrict(join(ballotsDir, pf), pf)
    const scoresArr = Array.isArray(scoreDoc) ? scoreDoc : scoreDoc.scores
    const prefsArr = Array.isArray(prefDoc) ? prefDoc : prefDoc.preferences
    if (!Array.isArray(scoresArr) || !Array.isArray(prefsArr)) {
      throw new Error(`Fail-closed: J${num} scores/preferences 必须是数组`)
    }

    const overallById = new Map()
    const dimsById = new Map()
    const p0FailedIds = new Set()
    for (const s of scoresArr) {
      if (!s || typeof s.id !== "string" || !idToSecret.has(s.id)) {
        throw new Error(`Fail-closed: J${num} 包含未知或无效盲测 ID (${String(s?.id)})`)
      }
      const sc = s.scores ?? {}
      const overall = requireFiniteNumber(sc.overall, `J${num} ${s.id} scores.overall`)
      overallById.set(s.id, overall)
      const dimScores = {}
      for (const dim of SIX_DIMS) {
        if (Object.prototype.hasOwnProperty.call(sc, dim)) {
          dimScores[dim] = requireFiniteNumber(sc[dim], `J${num} ${s.id} scores.${dim}`)
        }
      }
      dimsById.set(s.id, dimScores)
      if (s.p0ConsistencyFailed === true) p0FailedIds.add(s.id)
    }

    judges.push({
      judgeId: scoreDoc.judgeId ?? `J${num}`,
      model: scoreDoc.model ?? prefDoc.model ?? `judge-${num}`,
      scoresArr,
      prefsArr,
      overallById,
      dimsById,
      p0FailedIds,
    })
  }
  return judges
}

function validateAndIndexPreferences(judges, pairByKey, idToSecret) {
  const anySwappedGlobally = judges.some((j) => j.prefsArr.some((p) => p?.direction === "swapped"))
  const slotMetaById = new Map()
  const judgeSlotPrefs = new Map()

  for (const judge of judges) {
    const perSlot = new Map()
    const pairDirectionsSeen = new Map()
    for (const row of judge.prefsArr) {
      if (!row || typeof row !== "object") {
        throw new Error(`Fail-closed: ${judge.judgeId} 偏好条目非对象`)
      }
      if (!row.slotId || !row.pairKey || (row.direction !== "forward" && row.direction !== "swapped")) {
        throw new Error(`Fail-closed: ${judge.judgeId} 偏好条目缺少 slotId/pairKey/direction (${JSON.stringify(row)})`)
      }
      const pair = pairByKey.get(row.pairKey)
      if (!pair) {
        throw new Error(`Fail-closed: ${judge.judgeId} 引用未知 pairKey "${row.pairKey}"`)
      }
      if (!idToSecret.has(row.textA_id) || !idToSecret.has(row.textB_id)) {
        throw new Error(`Fail-closed: ${judge.judgeId} ${row.slotId} 引用未知映射 ID (${row.textA_id}, ${row.textB_id})`)
      }
      const expectedA = row.direction === "forward" ? pair.labelA : pair.labelB
      const expectedB = row.direction === "forward" ? pair.labelB : pair.labelA
      if (row.textA_id !== expectedA || row.textB_id !== expectedB) {
        throw new Error(`Fail-closed: ${judge.judgeId} ${row.slotId} (${row.direction}) textA_id/textB_id 与 pair-index 不一致`)
      }
      if (row.preference !== "A" && row.preference !== "B" && row.preference !== "tie") {
        throw new Error(`Fail-closed: ${judge.judgeId} ${row.slotId} preference 非法 (${String(row.preference)})`)
      }
      if (perSlot.has(row.slotId)) {
        throw new Error(`Fail-closed: ${judge.judgeId} 重复 slotId ${row.slotId}`)
      }
      perSlot.set(row.slotId, row)
      if (!slotMetaById.has(row.slotId)) {
        slotMetaById.set(row.slotId, { slotId: row.slotId, pairKey: row.pairKey, direction: row.direction })
      }
      let dirs = pairDirectionsSeen.get(row.pairKey)
      if (!dirs) {
        dirs = new Set()
        pairDirectionsSeen.set(row.pairKey, dirs)
      }
      dirs.add(row.direction)
    }

    for (const [pairKey] of pairByKey) {
      const dirs = pairDirectionsSeen.get(pairKey)
      if (!dirs || !dirs.has("forward")) {
        throw new Error(`Fail-closed: ${judge.judgeId} 缺失 pairKey "${pairKey}" 的 forward 槽位`)
      }
      if (anySwappedGlobally && !dirs.has("swapped")) {
        throw new Error(`Fail-closed: ${judge.judgeId} 缺失 pairKey "${pairKey}" 的 swapped 槽位`)
      }
    }
    judgeSlotPrefs.set(judge.judgeId, { perSlot })
  }

  return { slotMetaById, judgeSlotPrefs, anySwappedGlobally }
}

function collectP0FailedIds(judges, scorerBallots, telemetryRows, secretItems, idToSecret) {
  const p0FailedIds = new Set()
  for (const judge of judges) {
    for (const id of judge.p0FailedIds) p0FailedIds.add(id)
  }

  const { keyToId } = buildSecretItemLookup(secretItems)
  for (const b of scorerBallots) {
    if (b?.p0ConsistencyFailed === true) {
      if (idToSecret.has(b.chapterId)) p0FailedIds.add(b.chapterId)
      else if (keyToId.has(b.chapterId)) p0FailedIds.add(keyToId.get(b.chapterId))
    }
  }

  for (const id of resolveTelemetryP0FailedIds(secretItems, telemetryRows)) {
    p0FailedIds.add(id)
  }
  return p0FailedIds
}

function buildMultiScorerInputs(judges, scorerBallots, humanTruthRaw, secretItems, targetArm) {
  let ballots = scorerBallots
  if (ballots.length === 0) {
    ballots = []
    for (const judge of judges) {
      for (const s of judge.scoresArr) {
        ballots.push({
          chapterId: s.id,
          scorerId: judge.judgeId,
          p0ConsistencyFailed: s.p0ConsistencyFailed === true,
          scores: {
            overall: s.scores.overall,
            thrill: s.scores.thrill,
            pacing: s.scores.pacing ?? s.scores.rhythm,
            hook: s.scores.hook ?? s.scores.hook_strength,
            character: s.scores.character ?? s.scores.arc_consistency,
            conflict: s.scores.conflict,
            continuity: s.scores.continuity,
          },
        })
      }
    }
  }

  const ballotChapterIds = new Set(ballots.map((b) => b.chapterId))
  const chapterKeyToTargetBlindId = new Map()
  for (const item of secretItems) {
    const chPad3 = String(item.chapterIndex).padStart(3, "0")
    chapterKeyToTargetBlindId.set(`${item.bookId}-ch${chPad3}-${item.arm}`, item.id)
    chapterKeyToTargetBlindId.set(`${item.bookId}:ch${item.chapterIndex}:${item.arm}`, item.id)
    if (item.arm === targetArm) {
      chapterKeyToTargetBlindId.set(`${item.bookId}-ch${chPad3}`, item.id)
      chapterKeyToTargetBlindId.set(`${item.bookId}-ch${item.chapterIndex}`, item.id)
    }
  }

  const humanTruth = humanTruthRaw.map((sample, idx) => {
    if (!sample || typeof sample !== "object" || !sample.chapterId) {
      throw new Error(`Fail-closed: human-truth 第 ${idx + 1} 条缺少 chapterId`)
    }
    const sc = sample.scores ?? {}
    for (const [k, v] of Object.entries(sc)) {
      if (v !== undefined) requireFiniteNumber(v, `human-truth ${sample.chapterId} scores.${k}`)
    }
    const mappedId = ballotChapterIds.has(sample.chapterId)
      ? sample.chapterId
      : (chapterKeyToTargetBlindId.get(sample.chapterId) ?? sample.chapterId)
    return { ...sample, chapterId: mappedId }
  })

  return { ballots, humanTruth }
}

function decodeSlotChoice(slot, pair) {
  if (slot.preference === "tie") return "tie"
  const chosenId = slot.preference === "A" ? slot.textA_id : slot.textB_id
  if (chosenId === pair.idA) return "armA"
  if (chosenId === pair.idB) return "armB"
  throw new Error(`Fail-closed: ${slot.slotId} 选中 ID ${chosenId} 不属于配对 (${pair.idA}, ${pair.idB})`)
}

function computeAgreementAndPositionBias(judges, pairByKey, slotMetaById, judgeSlotPrefs) {
  let totalSwappedPairs = 0
  let consistentPairs = 0
  for (const judge of judges) {
    const { perSlot } = judgeSlotPrefs.get(judge.judgeId)
    for (const [pairKey] of pairByKey) {
      const fwd = perSlot.get(`${pairKey}::forward`)
      const swp = perSlot.get(`${pairKey}::swapped`)
      if (fwd && swp) {
        totalSwappedPairs += 1
        const wFwd = fwd.preference === "tie" ? "tie" : (fwd.preference === "A" ? fwd.textA_id : fwd.textB_id)
        const wSwp = swp.preference === "tie" ? "tie" : (swp.preference === "A" ? swp.textA_id : swp.textB_id)
        if (wFwd === wSwp) consistentPairs += 1
      }
    }
  }

  const sortedSlotIds = [...slotMetaById.keys()].sort()
  const categories = ["armB", "tie", "armA"]
  const cohensKappaPairwise = {}
  const matrix = sortedSlotIds.map((slotId) => {
    const meta = slotMetaById.get(slotId)
    const pair = pairByKey.get(meta.pairKey)
    return judges.map((j) => decodeSlotChoice(judgeSlotPrefs.get(j.judgeId).perSlot.get(slotId), pair))
  })

  for (let i = 0; i < judges.length; i += 1) {
    for (let j = i + 1; j < judges.length; j += 1) {
      const vec1 = matrix.map((row) => row[i])
      const vec2 = matrix.map((row) => row[j])
      const res = cohensKappaMulticlass(vec1, vec2, categories)
      cohensKappaPairwise[`${judges[i].judgeId}_${judges[j].judgeId}`] = res.kappa
    }
  }

  const fleissKappaAll = judges.length >= 2 ? fleissKappa(matrix, categories) : null
  return {
    positionBias: {
      totalSwappedPairs,
      consistentPairs,
      positionConsistencyRate: totalSwappedPairs > 0 ? round3(consistentPairs / totalSwappedPairs) : null,
    },
    interJudgeAgreement: {
      cohensKappaPairwise,
      fleissKappaAll,
    },
  }
}

export async function aggregateScores(options = {}) {
  const evidenceDir = options.evidenceDir ?? DEFAULT_EVIDENCE_DIR
  const ballotsDir = options.ballotsDir ?? join(evidenceDir, "judges")
  const seed = (options.seed ?? DEFAULT_SEED) >>> 0

  const secretDoc = readJsonSmartStrict(join(evidenceDir, "secret-mapping.json"), "secret-mapping.json")
  const pairDoc = readJsonSmartStrict(join(evidenceDir, "pair-index.json"), "pair-index.json")
  const secretItems = Array.isArray(secretDoc) ? secretDoc : secretDoc.items
  const rawPairs = Array.isArray(pairDoc) ? pairDoc : pairDoc.pairs
  if (!Array.isArray(secretItems) || secretItems.length === 0) {
    throw new Error("Fail-closed: secret-mapping.json 为空")
  }
  if (!Array.isArray(rawPairs) || rawPairs.length === 0) {
    throw new Error("Fail-closed: pair-index.json 为空")
  }

  const idToSecret = new Map()
  for (const item of secretItems) {
    if (!item || typeof item.id !== "string" || typeof item.arm !== "string" || item.arm.length === 0) {
      throw new Error(`Fail-closed: secret-mapping 存在无效条目: ${JSON.stringify(item)}`)
    }
    if (idToSecret.has(item.id)) {
      throw new Error(`Fail-closed: secret-mapping 存在重复 id: ${item.id}`)
    }
    idToSecret.set(item.id, item)
  }

  const pairs = rawPairs.map((p) => {
    const armA = p.armA ?? "premium"
    const armB = p.armB ?? "baseline"
    const comparison = p.comparison ?? `${armA}_vs_${armB}`
    const pairKey = p.pairKey ?? `${p.bookId}:ch${p.chapterIndex}:${comparison}`
    const idA = p.idA ?? p.premiumId ?? p.labelA
    const idB = p.idB ?? p.baselineId ?? p.labelB
    if (!idA || !idB || !p.labelA || !p.labelB || !idToSecret.has(idA) || !idToSecret.has(idB)) {
      throw new Error(`Fail-closed: pair-index 条目缺少或无法映射 ID: ${JSON.stringify(p)}`)
    }
    return { ...p, armA, armB, comparison, pairKey, idA, idB }
  })
  const pairByKey = new Map(pairs.map((p) => [p.pairKey, p]))

  const telemetryPath = options.telemetry ?? resolve(evidenceDir, "..", "arms", "arm-telemetry.jsonl")
  let telemetryRows = []
  if (options.telemetry) {
    telemetryRows = readJsonlSmart(telemetryPath, "arm-telemetry.jsonl")
  } else if (existsSync(telemetryPath)) {
    telemetryRows = readJsonlSmart(telemetryPath, "arm-telemetry.jsonl")
  }

  const scorerBallotsPath = join(ballotsDir, "scorer-ballots.json")
  let scorerBallots = []
  if (existsSync(scorerBallotsPath)) {
    const rawSb = readJsonSmartStrict(scorerBallotsPath, "scorer-ballots.json")
    const arr = Array.isArray(rawSb) ? rawSb : rawSb.ballots
    if (!Array.isArray(arr)) throw new Error("Fail-closed: scorer-ballots.json ballots 必须是数组")
    for (const b of arr) {
      if (!b || !b.chapterId || !b.scorerId) {
        throw new Error(`Fail-closed: scorer-ballots 缺少 chapterId/scorerId`)
      }
      for (const [k, v] of Object.entries(b.scores ?? {})) {
        if (v !== undefined) requireFiniteNumber(v, `scorer-ballots ${b.chapterId} (${b.scorerId}) scores.${k}`)
      }
    }
    scorerBallots = arr
  }

  const judges = loadJudgesAndBallots(ballotsDir, idToSecret)
  const { slotMetaById, judgeSlotPrefs } = validateAndIndexPreferences(judges, pairByKey, idToSecret)
  const p0FailedIds = collectP0FailedIds(judges, scorerBallots, telemetryRows, secretItems, idToSecret)

  const allArms = [...new Set(secretItems.map((i) => i.arm))]
  const targetArm =
    options.targetArm
    ?? allArms.find((a) => /^arm2/i.test(a) || a === "premium")
    ?? pairs[0].armA

  const arm2P0FailCount = secretItems.filter((item) => item.arm === targetArm && p0FailedIds.has(item.id)).length
  const vetoedCases = []
  const vetoedSeen = new Set()

  const pairsByComp = new Map()
  for (const p of pairs) {
    let arr = pairsByComp.get(p.comparison)
    if (!arr) {
      arr = []
      pairsByComp.set(p.comparison, arr)
    }
    arr.push(p)
  }

  const comparisons = {}
  for (const [compName, compPairs] of pairsByComp) {
    const pairDiffs = []
    const pairWinScores = []
    const byBookBuckets = new Map()
    const dimDiffBuckets = new Map(SIX_DIMS.map((d) => [d, []]))

    for (const p of compPairs) {
      const jDiffs = judges.map((j) => {
        const sA = requireFiniteNumber(j.overallById.get(p.idA), `${j.judgeId} overall (${p.idA})`)
        const sB = requireFiniteNumber(j.overallById.get(p.idB), `${j.judgeId} overall (${p.idB})`)
        return sA - sB
      })
      const avgDiff = mean(jDiffs)
      pairDiffs.push(avgDiff)

      for (const dim of SIX_DIMS) {
        const dVals = []
        for (const j of judges) {
          const dA = j.dimsById.get(p.idA)?.[dim]
          const dB = j.dimsById.get(p.idB)?.[dim]
          if (typeof dA === "number" && typeof dB === "number") dVals.push(dA - dB)
        }
        if (dVals.length === judges.length) dimDiffBuckets.get(dim).push(mean(dVals))
      }

      const armAFailed = p0FailedIds.has(p.idA)
      const armBFailed = p0FailedIds.has(p.idB)
      let pairWinScore
      if (armAFailed && !armBFailed) {
        pairWinScore = 0
        if (!vetoedSeen.has(p.pairKey)) {
          vetoedSeen.add(p.pairKey)
          vetoedCases.push({
            pairKey: p.pairKey,
            bookId: p.bookId,
            chapterIndex: p.chapterIndex,
            comparison: p.comparison,
            vetoedArm: p.armA,
            winnerArm: p.armB,
            reason: "p0_consistency_failed",
          })
        }
      } else if (!armAFailed && armBFailed) {
        pairWinScore = 1
        if (!vetoedSeen.has(p.pairKey)) {
          vetoedSeen.add(p.pairKey)
          vetoedCases.push({
            pairKey: p.pairKey,
            bookId: p.bookId,
            chapterIndex: p.chapterIndex,
            comparison: p.comparison,
            vetoedArm: p.armB,
            winnerArm: p.armA,
            reason: "p0_consistency_failed",
          })
        }
      } else if (armAFailed && armBFailed) {
        pairWinScore = 0
        if (!vetoedSeen.has(p.pairKey)) {
          vetoedSeen.add(p.pairKey)
          vetoedCases.push({
            pairKey: p.pairKey,
            bookId: p.bookId,
            chapterIndex: p.chapterIndex,
            comparison: p.comparison,
            vetoedArm: "both",
            winnerArm: null,
            reason: "both_p0_consistency_failed",
          })
        }
      } else {
        const judgeScores = judges.map((j) => {
          const { perSlot } = judgeSlotPrefs.get(j.judgeId)
          const slots = [perSlot.get(`${p.pairKey}::forward`), perSlot.get(`${p.pairKey}::swapped`)].filter(Boolean)
          const slotScores = slots.map((sl) => {
            const c = decodeSlotChoice(sl, p)
            return c === "armA" ? 1 : c === "armB" ? 0 : 0.5
          })
          return mean(slotScores)
        })
        pairWinScore = mean(judgeScores)
      }
      pairWinScores.push(pairWinScore)

      let bk = byBookBuckets.get(p.bookId)
      if (!bk) {
        bk = { diffs: [], wins: [] }
        byBookBuckets.set(p.bookId, bk)
      }
      bk.diffs.push(avgDiff)
      bk.wins.push(pairWinScore)
    }

    const compBoot = bootstrapCI(
      pairDiffs,
      BOOTSTRAP_RESAMPLES,
      0.05,
      (seed ^ hashSeedOffset(compName)) >>> 0,
    )
    const totalWins = pairWinScores.reduce((a, b) => a + b, 0)
    const debiasedWinRate = round3(totalWins / compPairs.length)
    const wilson95CI = wilsonScoreInterval(totalWins, compPairs.length)

    const byBook = {}
    for (const bookId of [...byBookBuckets.keys()].sort()) {
      const bk = byBookBuckets.get(bookId)
      const bkBoot = bootstrapCI(
        bk.diffs,
        BOOTSTRAP_RESAMPLES,
        0.05,
        (seed ^ hashSeedOffset(`${compName}:${bookId}`)) >>> 0,
      )
      const bkWins = bk.wins.reduce((a, b) => a + b, 0)
      const bkWilson = wilsonScoreInterval(bkWins, bk.diffs.length)
      byBook[bookId] = {
        nPairs: bk.diffs.length,
        medianDelta: bkBoot.median,
        meanDelta: round3(mean(bk.diffs)),
        bootstrap95CI: [bkBoot.lower, bkBoot.upper],
        debiasedWinRate: round3(bkWins / bk.diffs.length),
        wilson95CI: bkWilson,
        wilsonLower: bkWilson[0],
      }
    }

    const byDimension = {}
    for (const dim of SIX_DIMS) {
      const vals = dimDiffBuckets.get(dim)
      if (vals.length === compPairs.length) {
        const dBoot = bootstrapCI(
          vals,
          BOOTSTRAP_RESAMPLES,
          0.05,
          (seed ^ hashSeedOffset(`${compName}:${dim}`)) >>> 0,
        )
        byDimension[dim] = {
          medianDelta: dBoot.median,
          meanDelta: round3(mean(vals)),
          bootstrap95CI: [dBoot.lower, dBoot.upper],
        }
      }
    }

    comparisons[compName] = {
      armA: compPairs[0].armA,
      armB: compPairs[0].armB,
      nPairs: compPairs.length,
      overallMedianDelta: compBoot.median,
      overallMeanDelta: round3(mean(pairDiffs)),
      bootstrap95CI: [compBoot.lower, compBoot.upper],
      debiasedWinRate,
      wilson95CI,
      byBook,
      byDimension,
    }
  }

  const { positionBias, interJudgeAgreement } = computeAgreementAndPositionBias(
    judges,
    pairByKey,
    slotMetaById,
    judgeSlotPrefs,
  )

  const analyzers = await loadScoringAnalyzers()
  const targetTelemetry = telemetryRows.filter((r) => r.arm === targetArm)
  const telCvs = targetTelemetry
    .map((r) => r.sentenceLengthCV)
    .filter((v) => typeof v === "number" && Number.isFinite(v))
  const telBinos = targetTelemetry
    .map((r) => r.binocularsContrast ?? r.contrastRatio ?? r.binoculars?.contrastRatio)
    .filter((v) => typeof v === "number" && Number.isFinite(v))

  let arm2SentenceLengthCV = telCvs.length > 0 ? round3(mean(telCvs)) : null
  let arm2MeanBinocularsContrast = telBinos.length > 0 ? round3(mean(telBinos)) : null

  const poolPath = join(evidenceDir, "evidence-pool.json")
  if ((arm2SentenceLengthCV === null || arm2MeanBinocularsContrast === null) && existsSync(poolPath)) {
    const poolDoc = readJsonSmartStrict(poolPath, "evidence-pool.json")
    const poolItems = Array.isArray(poolDoc) ? poolDoc : poolDoc.items ?? []
    const textById = new Map(poolItems.map((it) => [it.id, it.text]))
    const targetTexts = secretItems
      .filter((item) => item.arm === targetArm)
      .map((item) => textById.get(item.id))
      .filter((t) => typeof t === "string" && t.trim().length > 0)
    if (targetTexts.length > 0) {
      if (arm2SentenceLengthCV === null) {
        const cvs = targetTexts.map((t) => analyzers.coefficientOfVariation(analyzers.splitSentences(t)))
        arm2SentenceLengthCV = round3(mean(cvs))
      }
      if (arm2MeanBinocularsContrast === null) {
        const contrasts = targetTexts.map((t) => analyzers.computeContrast(t).contrastRatio)
        arm2MeanBinocularsContrast = round3(mean(contrasts))
      }
    }
  }

  let humanTruthSentenceLengthCV = null
  if (options.sealedTruth) {
    const sealedRows = readJsonlSmart(options.sealedTruth, "sealed-ground-truth.jsonl")
    const sealedCvs = []
    for (const row of sealedRows) {
      if (typeof row.sentenceLengthCV === "number" && Number.isFinite(row.sentenceLengthCV)) {
        sealedCvs.push(row.sentenceLengthCV)
      } else {
        const truthText = row.heldOutSuffix ?? row.content ?? row.text
        if (typeof truthText === "string" && truthText.trim().length > 0) {
          sealedCvs.push(analyzers.coefficientOfVariation(analyzers.splitSentences(truthText)))
        }
      }
    }
    if (sealedCvs.length > 0) humanTruthSentenceLengthCV = round3(mean(sealedCvs))
  }

  let humanTruthRaw = []
  if (options.humanTruth) {
    if (options.humanTruth.endsWith(".jsonl")) {
      humanTruthRaw = readJsonlSmart(options.humanTruth, "human-truth")
    } else {
      const parsed = readJsonSmartStrict(options.humanTruth, "human-truth")
      humanTruthRaw = Array.isArray(parsed) ? parsed : (parsed.samples ?? [])
    }
  }

  const { ballots, humanTruth } = buildMultiScorerInputs(
    judges,
    scorerBallots,
    humanTruthRaw,
    secretItems,
    targetArm,
  )
  const multiReport = analyzers.evaluateMultiScorerDataset({ ballots, humanTruth })

  const summary = {
    schema: "track-c-cont-aggregate/1.0",
    seed,
    targetArm,
    sampleSize: pairs.length,
    judges: judges.map((j) => `${j.judgeId}-${j.model.includes("/") ? j.model.split("/").pop() : j.model}`),
    productHardGate: false,
    gatePriority: multiReport.gatePriority,
    p0ConsistencyGate: {
      arm2P0FailCount,
      vetoedCases,
    },
    positionBias,
    interJudgeAgreement,
    comparisons,
    rhythmAndContrast: {
      arm2SentenceLengthCV,
      humanTruthSentenceLengthCV,
      arm2MeanBinocularsContrast,
    },
    multiScorerCalibration: {
      spearman: multiReport.humanCalibration.dimensions.overall.spearman,
      meanBias: multiReport.humanCalibration.dimensions.overall.meanBias,
      mae: multiReport.humanCalibration.dimensions.overall.mae,
      sampleCount: multiReport.humanCalibration.sampleCount,
    },
  }

  if (options.out) {
    mkdirSync(dirname(options.out), { recursive: true })
    writeFileSync(options.out, JSON.stringify(summary, null, 2) + "\n", "utf8")
  }
  return summary
}

function renderTextReport(summary) {
  const lines = [
    "═".repeat(60),
    `Track C-Cont 盲测统计聚合报告 (${summary.schema})`,
    "═".repeat(60),
    `seed=${summary.seed} | targetArm=${summary.targetArm} | productHardGate=${summary.productHardGate}`,
    `P0 Gate: arm2P0FailCount=${summary.p0ConsistencyGate.arm2P0FailCount}, vetoedCases=${summary.p0ConsistencyGate.vetoedCases.length}`,
    `Position Bias: consistent=${summary.positionBias.consistentPairs}/${summary.positionBias.totalSwappedPairs} (rate=${summary.positionBias.positionConsistencyRate})`,
    `Agreement: fleissKappa=${summary.interJudgeAgreement.fleissKappaAll}, pairwiseCohen=${JSON.stringify(summary.interJudgeAgreement.cohensKappaPairwise)}`,
  ]
  for (const [compName, comp] of Object.entries(summary.comparisons)) {
    lines.push(
      `[${compName}] n=${comp.nPairs}, medianDelta=${comp.overallMedianDelta}, bootstrap95CI=${JSON.stringify(comp.bootstrap95CI)}, winRate=${comp.debiasedWinRate}, wilson95CI=${JSON.stringify(comp.wilson95CI)}`,
    )
  }
  lines.push(`Rhythm & Contrast: ${JSON.stringify(summary.rhythmAndContrast)}`)
  lines.push(`MultiScorer Calibration: ${JSON.stringify(summary.multiScorerCalibration)}`)
  return lines.join("\n") + "\n"
}

async function main() {
  let args
  try {
    args = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    writeCliError("ab-score-aggregate", err, usage())
    process.exit(1)
  }
  if (args.help) {
    process.stdout.write(`${usage()}\n`)
    process.exit(0)
  }
  try {
    const summary = await aggregateScores(args)
    if (args.json) {
      process.stdout.write(JSON.stringify(summary, null, 2) + "\n")
    } else {
      process.stdout.write(renderTextReport(summary))
    }
  } catch (err) {
    writeCliError("ab-score-aggregate", err)
    process.exit(1)
  }
}

if (isDirectCliRun(import.meta.url)) {
  await main()
}
