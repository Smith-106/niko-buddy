#!/usr/bin/env node
/**
 * ab-inspect-judge-data.mjs — Track C-Cont 盲评判官数据质量、盲化均衡与 AB/BA 换位完整性检查
 */
import { existsSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isDirectCliRun, readJsonSmartStrict, round3, writeCliError } from "./track-c-cont-lib.mjs"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_EVIDENCE_DIR = resolve(SCRIPT_DIR, "..", "docs", "p6", "ab-evidence")
const SIX_DIMS = ["thrill", "arc_consistency", "hook_strength", "salient_detail", "rhythm", "immersion"]

export function usage() {
  return `ab-inspect-judge-data.mjs — Inspect blind judge scores, preferences, and AB/BA slot completeness

Usage:
  node scripts/ab-inspect-judge-data.mjs [options]

Options:
  --evidence-dir <dir>   Evidence directory with secret-mapping.json & pair-index.json
  --ballots-dir <dir>    Directory containing judge-*-{scores,preferences}.json (default: <evidence-dir>/judges)
  --strict               Exit 1 on any NaN/missing score, invalid preference, misaligned slot, or incomplete AB/BA swap
  --json                 Emit JSON inspection report to stdout
  --help, -h             Show this help message and exit 0`
}

export function parseCliArgs(argv) {
  const args = {
    evidenceDir: DEFAULT_EVIDENCE_DIR,
    ballotsDir: null,
    strict: false,
    json: false,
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
    } else if (token === "--strict") {
      args.strict = true
    } else if (token === "--json") {
      args.json = true
    } else {
      throw new Error(`unknown argument: ${token}`)
    }
  }
  if (!args.ballotsDir) {
    args.ballotsDir = join(args.evidenceDir, "judges")
  }
  return args
}

function median(values) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

function normalizePairRecord(p) {
  const armA = p.armA ?? "premium"
  const armB = p.armB ?? "baseline"
  const comparison = p.comparison ?? `${armA}_vs_${armB}`
  const pairKey = p.pairKey ?? `${p.bookId}:ch${p.chapterIndex}:${comparison}`
  const idA = p.idA ?? p.premiumId ?? p.labelA
  const idB = p.idB ?? p.baselineId ?? p.labelB
  return { ...p, armA, armB, comparison, pairKey, idA, idB }
}

function slotWinnerId(slot) {
  if (slot.preference === "A") return slot.textA_id
  if (slot.preference === "B") return slot.textB_id
  if (slot.preference === "tie") return "tie"
  return null
}

function inspectJudgeScores(judgeId, scoreDoc, secretIds, idToSecret, issues, strict) {
  const rows = Array.isArray(scoreDoc) ? scoreDoc : scoreDoc.scores
  if (!Array.isArray(rows)) {
    issues.push(`${judgeId}: scores 必须是数组`)
    return null
  }
  const seenIds = new Set()
  const overallValues = []
  const byArm = {}
  let invalidScores = 0
  let p0FailCount = 0

  for (const row of rows) {
    if (!row || typeof row.id !== "string") {
      issues.push(`${judgeId}: 评分项缺少 id`)
      invalidScores += 1
      continue
    }
    if (seenIds.has(row.id)) issues.push(`${judgeId}: 重复评分 ID ${row.id}`)
    seenIds.add(row.id)
    if (!secretIds.has(row.id)) issues.push(`${judgeId}: 未知盲测 ID ${row.id}`)

    if (row.p0ConsistencyFailed === true) p0FailCount += 1
    else if (strict && row.p0ConsistencyFailed !== undefined && row.p0ConsistencyFailed !== null && typeof row.p0ConsistencyFailed !== "boolean") {
      issues.push(`${judgeId}: ${row.id} p0ConsistencyFailed 类型非法`)
    }

    const sc = row.scores ?? {}
    if (typeof sc.overall !== "number" || !Number.isFinite(sc.overall)) {
      issues.push(`${judgeId}: ${row.id} overall 分数非法 (${String(sc.overall)})`)
      invalidScores += 1
    } else {
      overallValues.push(sc.overall)
      const arm = idToSecret.get(row.id)?.arm ?? "unknown"
      if (!byArm[arm]) byArm[arm] = []
      byArm[arm].push(sc.overall)
    }
    for (const dim of SIX_DIMS) {
      if (Object.prototype.hasOwnProperty.call(sc, dim)) {
        if (typeof sc[dim] !== "number" || !Number.isFinite(sc[dim])) {
          issues.push(`${judgeId}: ${row.id} 维度 ${dim} 分数非法 (${String(sc[dim])})`)
          invalidScores += 1
        }
      }
    }
  }

  const missingIds = [...secretIds].filter((id) => !seenIds.has(id))
  if (missingIds.length > 0) {
    issues.push(`${judgeId}: 缺失评分 ID (${missingIds.length} 条): ${missingIds.slice(0, 5).join(",")}`)
  }

  const armMedians = {}
  for (const [arm, vals] of Object.entries(byArm)) {
    armMedians[arm] = { count: vals.length, median: median(vals) }
  }

  return {
    scoredCount: rows.length,
    uniqueScoredIds: seenIds.size,
    missingIds,
    invalidScores,
    p0FailCount,
    overallMin: overallValues.length > 0 ? Math.min(...overallValues) : null,
    overallMax: overallValues.length > 0 ? Math.max(...overallValues) : null,
    overallMedian: median(overallValues),
    byArm: armMedians,
  }
}

function inspectJudgePreferences(judgeId, prefDoc, pairByKey, idToSecret, issues, strict) {
  const rows = Array.isArray(prefDoc) ? prefDoc : prefDoc.preferences
  if (!Array.isArray(rows)) {
    issues.push(`${judgeId}: preferences 必须是数组`)
    return null
  }
  const pairByEndpoints = new Map()
  for (const p of pairByKey.values()) {
    pairByEndpoints.set(`${p.labelA}:${p.labelB}`, { pair: p, direction: "forward" })
    pairByEndpoints.set(`${p.labelB}:${p.labelA}`, { pair: p, direction: "swapped" })
  }
  const positionCounts = { A: 0, B: 0, tie: 0, invalid: 0 }
  const armWinCounts = {}
  const byPairKey = new Map()
  let misaligned = 0
  let hasAnySwapped = false

  for (const row of rows) {
    if (!row || typeof row !== "object") {
      issues.push(`${judgeId}: preference 项非对象`)
      positionCounts.invalid += 1
      continue
    }
    if (strict) {
      if (!row.slotId || !row.pairKey || (row.direction !== "forward" && row.direction !== "swapped")) {
        issues.push(`${judgeId}: 偏好槽缺少 slotId/pairKey/direction (${JSON.stringify(row)})`)
        misaligned += 1
      }
    }
    const legacyMatch = !row.pairKey ? pairByEndpoints.get(`${row.textA_id}:${row.textB_id}`) : null
    const resolvedPairKey = row.pairKey ?? legacyMatch?.pair.pairKey ?? null
    const resolvedDirection = row.direction ?? legacyMatch?.direction ?? "forward"
    const pair = resolvedPairKey ? pairByKey.get(resolvedPairKey) : null
    if (row.pairKey && !pair) {
      issues.push(`${judgeId}: 未知 pairKey ${row.pairKey}`)
      misaligned += 1
    }
    const secA = idToSecret.get(row.textA_id)
    const secB = idToSecret.get(row.textB_id)
    if (!secA || !secB) {
      issues.push(`${judgeId}: 偏好引用未知盲测 ID (${row.textA_id}, ${row.textB_id})`)
      misaligned += 1
    }
    if (pair && (resolvedDirection === "forward" || resolvedDirection === "swapped")) {
      const expectedA = resolvedDirection === "forward" ? pair.labelA : pair.labelB
      const expectedB = resolvedDirection === "forward" ? pair.labelB : pair.labelA
      if (row.textA_id !== expectedA || row.textB_id !== expectedB) {
        issues.push(`${judgeId}: ${row.slotId ?? resolvedPairKey} textA_id/textB_id 与 pair-index (${resolvedDirection}) 不一致`)
        misaligned += 1
      }
    }

    if (row.preference === "A" || row.preference === "B" || row.preference === "tie") {
      positionCounts[row.preference] += 1
      if (row.preference === "tie") {
        armWinCounts.tie = (armWinCounts.tie ?? 0) + 1
      } else {
        const chosenArm = (row.preference === "A" ? secA : secB)?.arm ?? "unknown"
        armWinCounts[chosenArm] = (armWinCounts[chosenArm] ?? 0) + 1
      }
    } else {
      positionCounts.invalid += 1
      issues.push(`${judgeId}: ${row.slotId ?? `${row.textA_id}:${row.textB_id}`} preference 非法 (${String(row.preference)})`)
    }

    if (resolvedDirection === "swapped") hasAnySwapped = true
    if (resolvedPairKey) {
      let bucket = byPairKey.get(resolvedPairKey)
      if (!bucket) {
        bucket = {}
        byPairKey.set(resolvedPairKey, bucket)
      }
      if (bucket[resolvedDirection]) {
        issues.push(`${judgeId}: pairKey ${resolvedPairKey} 存在重复 ${resolvedDirection} 槽位`)
      }
      bucket[resolvedDirection] = row
    }
  }

  let missingForward = 0
  let missingSwapped = 0
  let swappedPairsTotal = 0
  let swappedConsistent = 0
  const flippedPairs = []

  for (const [pairKey] of pairByKey) {
    const bucket = byPairKey.get(pairKey)
    if (!bucket || !bucket.forward) missingForward += 1
    if (hasAnySwapped && (!bucket || !bucket.swapped)) missingSwapped += 1
    if (bucket?.forward && bucket?.swapped) {
      swappedPairsTotal += 1
      const wFwd = slotWinnerId(bucket.forward)
      const wSwp = slotWinnerId(bucket.swapped)
      if (wFwd !== null && wFwd === wSwp) {
        swappedConsistent += 1
      } else {
        flippedPairs.push(pairKey)
      }
    }
  }

  if (missingForward > 0) issues.push(`${judgeId}: 缺失 ${missingForward} 个 forward 配对槽`)
  if (hasAnySwapped && missingSwapped > 0) issues.push(`${judgeId}: 缺失 ${missingSwapped} 个 swapped 配对槽`)

  return {
    totalSlots: rows.length,
    misaligned,
    positionCounts,
    armWinCounts,
    hasSwappedSlots: hasAnySwapped,
    swappedPairsTotal,
    swappedConsistent,
    positionConsistencyRate: swappedPairsTotal > 0 ? round3(swappedConsistent / swappedPairsTotal) : null,
    flippedPairs,
  }
}

export function inspectJudgeData(options = {}) {
  const evidenceDir = options.evidenceDir ?? DEFAULT_EVIDENCE_DIR
  const ballotsDir = options.ballotsDir ?? join(evidenceDir, "judges")
  const strict = Boolean(options.strict)

  const secretDoc = readJsonSmartStrict(join(evidenceDir, "secret-mapping.json"), "secret-mapping.json")
  const pairDoc = readJsonSmartStrict(join(evidenceDir, "pair-index.json"), "pair-index.json")

  const secretItems = Array.isArray(secretDoc) ? secretDoc : secretDoc.items
  const rawPairs = Array.isArray(pairDoc) ? pairDoc : pairDoc.pairs
  if (!Array.isArray(secretItems) || secretItems.length === 0) {
    throw new Error("secret-mapping.json 为空或格式非法")
  }
  if (!Array.isArray(rawPairs) || rawPairs.length === 0) {
    throw new Error("pair-index.json 为空或格式非法")
  }
  if (!existsSync(ballotsDir)) {
    throw new Error(`--ballots-dir 目录不存在: ${ballotsDir}`)
  }

  const pairs = rawPairs.map(normalizePairRecord)
  const idToSecret = new Map()
  for (const item of secretItems) idToSecret.set(item.id, item)
  const secretIds = new Set(idToSecret.keys())
  const pairByKey = new Map()
  for (const p of pairs) pairByKey.set(p.pairKey, p)

  const blindingBalance = {}
  for (const p of pairs) {
    const labelAArm = idToSecret.get(p.labelA)?.arm ?? "unknown"
    const labelBArm = idToSecret.get(p.labelB)?.arm ?? "unknown"
    if (!blindingBalance[p.comparison]) {
      blindingBalance[p.comparison] = { total: 0, labelA_is_armA: 0, labelA_is_armB: 0, unmapped: 0 }
    }
    const stat = blindingBalance[p.comparison]
    stat.total += 1
    if (labelAArm === p.armA && labelBArm === p.armB) stat.labelA_is_armA += 1
    else if (labelAArm === p.armB && labelBArm === p.armA) stat.labelA_is_armB += 1
    else stat.unmapped += 1
  }

  const dirFiles = readdirSync(ballotsDir)
  const scoreFileMap = new Map()
  const prefFileMap = new Map()
  for (const f of dirFiles) {
    const sm = f.match(/^judge-(\d+)-scores\.json$/)
    if (sm) scoreFileMap.set(Number(sm[1]), f)
    const pm = f.match(/^judge-(\d+)-preferences\.json$/)
    if (pm) prefFileMap.set(Number(pm[1]), f)
  }

  const judgeNums = [...new Set([...scoreFileMap.keys(), ...prefFileMap.keys()])].sort((a, b) => a - b)
  if (judgeNums.length === 0) {
    throw new Error(`--ballots-dir 中未找到 judge-*-scores.json / judge-*-preferences.json: ${ballotsDir}`)
  }

  const issues = []
  const judgesReport = {}
  for (const num of judgeNums) {
    const judgeId = `J${num}`
    const sf = scoreFileMap.get(num)
    const pf = prefFileMap.get(num)
    if (!sf) issues.push(`${judgeId}: 缺少 judge-${num}-scores.json`)
    if (!pf) issues.push(`${judgeId}: 缺少 judge-${num}-preferences.json`)

    const scoreSummary = sf
      ? inspectJudgeScores(judgeId, readJsonSmartStrict(join(ballotsDir, sf), sf), secretIds, idToSecret, issues, strict)
      : null
    const prefSummary = pf
      ? inspectJudgePreferences(judgeId, readJsonSmartStrict(join(ballotsDir, pf), pf), pairByKey, idToSecret, issues, strict)
      : null
    judgesReport[judgeId] = { scores: scoreSummary, preferences: prefSummary }
  }

  const scorerBallotsPath = join(ballotsDir, "scorer-ballots.json")
  let scorerBallotsSummary = null
  if (existsSync(scorerBallotsPath)) {
    const rawBallots = readJsonSmartStrict(scorerBallotsPath, "scorer-ballots.json")
    const ballots = Array.isArray(rawBallots) ? rawBallots : rawBallots.ballots
    if (!Array.isArray(ballots)) {
      issues.push("scorer-ballots.json 格式非法: ballots 必须是数组")
    } else {
      let p0FailedBallots = 0
      for (const b of ballots) {
        if (b?.p0ConsistencyFailed === true) p0FailedBallots += 1
        if (typeof b?.scores?.overall !== "number" || !Number.isFinite(b.scores.overall)) {
          issues.push(`scorer-ballots 存在非有限 overall 分数: ${JSON.stringify(b?.chapterId)}`)
        }
      }
      scorerBallotsSummary = { totalBallots: ballots.length, p0FailedBallots }
    }
  }

  return {
    ok: issues.length === 0,
    strict,
    secretCount: secretIds.size,
    pairCount: pairs.length,
    blindingBalance,
    judges: judgesReport,
    scorerBallots: scorerBallotsSummary,
    issues,
  }
}

function main() {
  let args
  try {
    args = parseCliArgs(process.argv.slice(2))
  } catch (err) {
    writeCliError("ab-inspect-judge-data", err, usage())
    process.exit(1)
  }
  if (args.help) {
    process.stdout.write(`${usage()}\n`)
    process.exit(0)
  }

  let report
  try {
    report = inspectJudgeData(args)
  } catch (err) {
    writeCliError("ab-inspect-judge-data", err)
    process.exit(1)
  }

  if (args.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n")
  } else {
    process.stdout.write(`Secret IDs: ${report.secretCount} | Pairs: ${report.pairCount}\n`)
    process.stdout.write("\n=== 盲化均衡度 (via secret-mapping.json) ===\n")
    for (const [comp, b] of Object.entries(report.blindingBalance)) {
      process.stdout.write(`  ${comp}: total=${b.total}, labelA_is_armA=${b.labelA_is_armA}, labelA_is_armB=${b.labelA_is_armB}\n`)
    }
    for (const [judgeId, jr] of Object.entries(report.judges)) {
      process.stdout.write(`\n=== ${judgeId} ===\n`)
      if (jr.scores) {
        process.stdout.write(
          `  Scores: ${jr.scores.scoredCount}/${report.secretCount}, missing=${jr.scores.missingIds.length}, invalid=${jr.scores.invalidScores}, p0Fail=${jr.scores.p0FailCount}, median=${jr.scores.overallMedian}\n`,
        )
      }
      if (jr.preferences) {
        process.stdout.write(
          `  Prefs: slots=${jr.preferences.totalSlots}, pos=${JSON.stringify(jr.preferences.positionCounts)}, arms=${JSON.stringify(jr.preferences.armWinCounts)}, swapConsistent=${jr.preferences.positionConsistencyRate ?? "N/A"}\n`,
        )
      }
    }
    if (report.scorerBallots) {
      process.stdout.write(`\nScorer Ballots: total=${report.scorerBallots.totalBallots}, p0Failed=${report.scorerBallots.p0FailedBallots}\n`)
    }
    if (report.issues.length > 0) {
      process.stderr.write(`\n[ab-inspect-judge-data] Issues (${report.issues.length}):\n`)
      for (const issue of report.issues) process.stderr.write(`  - ${issue}\n`)
    }
  }

  if (args.strict && !report.ok) {
    process.exit(1)
  }
}

if (isDirectCliRun(import.meta.url)) {
  main()
}
