#!/usr/bin/env node
/**
 * Track L9 跨模型判官校准 CLI 报告器。
 *
 * 用法：
 *   node scripts/l9-calibrate-report.mjs --self-check
 *   node scripts/l9-calibrate-report.mjs --input path/to/eval-samples.json
 *
 * 严格遵守 Track A/L9 门控优先级（Consistency P0 > Anti-AI P1 > Quality P2）；
 * 不会编造真实 LLM 评分，仅对传入的真实或基准夹具样本执行确定性校准与核验。
 */

import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"

const DIMS = ["consistency", "character", "continuity", "thrill", "pacing", "pull"]

function round4(n) {
  return Math.round(n * 10000) / 10000
}

function median(values) {
  if (!values.length) return 0
  const s = [...values].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? round4(s[m]) : round4((s[m - 1] + s[m]) / 2)
}

function clamp(v) {
  return round4(Math.max(0, Math.min(10, v)))
}

function evaluate(payload) {
  const { samples = [], mechanicalGates = [], anchors = {} } = payload
  const judges = [...new Set(samples.map((s) => s.judgeModel))].sort()
  const chapters = [...new Set([...samples.map((s) => s.chapterId), ...mechanicalGates.map((g) => g.chapterId)])].sort()

  const judgeChapter = new Map()
  for (const j of judges) {
    const chMap = new Map()
    for (const ch of chapters) {
      const list = samples.filter((s) => s.judgeModel === j && s.chapterId === ch)
      if (!list.length) continue
      const dims = Object.fromEntries(DIMS.map((d) => [d, median(list.map((x) => x.scores[d]))]))
      const overall = median(list.map((x) => DIMS.reduce((a, d) => a + x.scores[d], 0) / DIMS.length))
      chMap.set(ch, { dims, overall })
    }
    judgeChapter.set(j, chMap)
  }

  const refByChapter = new Map()
  for (const ch of chapters) {
    if (anchors[ch]) {
      refByChapter.set(ch, anchors[ch])
    } else {
      refByChapter.set(
        ch,
        Object.fromEntries(
          DIMS.map((d) => [
            d,
            median(judges.map((j) => judgeChapter.get(j).get(ch)?.dims[d]).filter((v) => typeof v === "number")),
          ]),
        ),
      )
    }
  }

  const offsets = new Map()
  for (const j of judges) {
    const chMap = judgeChapter.get(j)
    const dimOff = Object.fromEntries(
      DIMS.map((d) => [d, median([...chMap.entries()].map(([ch, e]) => e.dims[d] - refByChapter.get(ch)[d]))]),
    )
    offsets.set(j, dimOff)
  }

  const calibrated = samples.map((s) => {
    const off = offsets.get(s.judgeModel)
    const scores = Object.fromEntries(DIMS.map((d) => [d, clamp(s.scores[d] - off[d])]))
    const overall = clamp(DIMS.reduce((a, d) => a + scores[d], 0) / DIMS.length)
    return { ...s, scores, overall }
  })

  const blockReasons = []
  const gateMap = new Map(mechanicalGates.map((g) => [g.chapterId, g]))
  const chapterRows = chapters.map((ch) => {
    const rows = calibrated.filter((s) => s.chapterId === ch)
    const gate = gateMap.get(ch) ?? { consistencyPassed: false, antiAiPassed: false, fullContextWindow: false }
    const overallMed = median(rows.map((r) => r.overall))
    const consMed = median(rows.map((r) => r.scores.consistency))
    if (!gate.consistencyPassed) blockReasons.push(`P0_CONSISTENCY_FAILED:${ch}`)
    if (!gate.antiAiPassed) blockReasons.push(`P1_ANTI_AI_FAILED:${ch}`)
    if (!gate.fullContextWindow) blockReasons.push(`PROTOCOL_CONTEXT_WINDOW_MISSING:${ch}`)
    if (rows.length < 5) blockReasons.push(`INSUFFICIENT_SAMPLES:${ch}:${rows.length}<5`)
    if (consMed < 8.0) blockReasons.push(`CONSISTENCY_SCORE_BELOW_FLOOR:${ch}:${consMed}`)
    if (overallMed < 9.0) blockReasons.push(`OVERALL_BELOW_L9_TARGET:${ch}:${overallMed}`)
    return { chapterId: ch, sampleCount: rows.length, calibratedOverallMedian: overallMed, consistencyMedian: consMed }
  })

  const fingerprint = createHash("sha256").update(JSON.stringify({ judges, chapterRows })).digest("hex")
  return {
    verdict: blockReasons.length === 0 ? "PASS" : "RELEASE_BLOCKED",
    judges,
    offsets: Object.fromEntries(offsets.entries()),
    chapters: chapterRows,
    blockReasons,
    measurementFingerprint: fingerprint,
  }
}

const args = process.argv.slice(2)
if (args.includes("--self-check")) {
  const mk = (v) => Object.fromEntries(DIMS.map((d) => [d, v]))
  const samples = []
  for (const [ch, base] of [["ch01", 9.1], ["ch02", 9.2], ["ch03", 9.3]]) {
    for (let i = 0; i < 3; i += 1) {
      samples.push({ chapterId: ch, judgeModel: "kiro-sonnet-5.5", sampleIndex: i, scores: mk(base) })
      samples.push({ chapterId: ch, judgeModel: "deepseek-v4-pro", sampleIndex: i, scores: mk(base - 1.2) })
    }
  }
  const report = evaluate({
    samples,
    anchors: { ch01: mk(9.1), ch02: mk(9.2), ch03: mk(9.3) },
    mechanicalGates: ["ch01", "ch02", "ch03"].map((chapterId) => ({
      chapterId,
      consistencyPassed: true,
      antiAiPassed: true,
      fullContextWindow: true,
    })),
  })
  if (report.verdict !== "PASS") {
    console.error("l9-calibrate-report self-check FAILED:", report)
    process.exit(1)
  }
  console.log(JSON.stringify({ selfCheck: "PASS", ...report }, null, 2))
} else {
  const inputIdx = args.indexOf("--input")
  if (inputIdx === -1 || !args[inputIdx + 1]) {
    console.error("Usage: node scripts/l9-calibrate-report.mjs --self-check | --input <file.json>")
    process.exit(2)
  }
  const payload = JSON.parse(readFileSync(args[inputIdx + 1], "utf8"))
  const report = evaluate(payload)
  console.log(JSON.stringify(report, null, 2))
  if (report.verdict !== "PASS") process.exit(1)
}
