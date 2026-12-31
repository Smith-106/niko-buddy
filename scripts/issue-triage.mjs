#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
/**
 * issue-triage.mjs — GitHub Issue 入口分诊、规模评估与批次装箱脚本。
 *
 * 规则摘要：
 *   - 规模分级：S (<=3) / M (<=8) / L (<=15) / XL (>15)
 *   - 自动标记：bundle / mixed / no-repro / no-anchor
 *   - 装箱约束：Bug 优先（P0 > P1 > P2）、单轮子项 <= maxItems（默认 20）、超大 Issue 独占标「需拆分」、
 *     RFC 与 Bug 严格分轮且每轮最多 1 个 RFC
 *
 * 用法：
 *   node scripts/issue-triage.mjs <编号...> [--max-items 20] [--json] [--repo Smith-106/niko-buddy]
 *   node scripts/issue-triage.mjs --state open [--limit 50] [--max-items 20] [--json] [--repo Smith-106/niko-buddy]
 */

import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

const DEFAULT_REPO = "Smith-106/niko-buddy"
const DEFAULT_MAX_ITEMS = 20
const DEFAULT_LIMIT = 50

const RFC_TITLE_RE = /\b(?:RFC|Feature)\b/i
const BUG_TITLE_RE = /\bBug\b/i
const REPRO_RE = /复现|復現|repro/i
const FILE_REF_RE = /[\w./-]+\.(?:ts|tsx|rs|mjs|json)\b/gi
const SUB_ITEM_LINE_RE = /^(?:\s*\d+[.)、]\s*|\s*[-*]\s+|#{3,4}\s+)/
const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2 }

function normalizeLabels(labels) {
  if (!Array.isArray(labels)) return []
  return labels
    .map((item) => (typeof item === "string" ? item : String(item?.name ?? "")))
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
}

function detectPriority(title) {
  const t = String(title ?? "")
  if (/\bP0\b/i.test(t)) return "P0"
  if (/\bP1\b/i.test(t)) return "P1"
  return "P2"
}

function countSubItems(body) {
  let count = 0
  for (const line of String(body ?? "").split(/\r?\n/)) {
    if (SUB_ITEM_LINE_RE.test(line)) {
      count += 1
    }
  }
  return count
}

function countUniqueFileRefs(body) {
  const matches = String(body ?? "").match(FILE_REF_RE) ?? []
  return new Set(matches.map((m) => m.toLowerCase())).size
}

function classifySize(subItems) {
  if (subItems <= 3) return "S"
  if (subItems <= 8) return "M"
  if (subItems <= 15) return "L"
  return "XL"
}

/**
 * 分析单条 Issue 的类别、优先级、子项数、代码锚点数、规模分级与风险标记。
 */
export function analyzeIssue({ number, title, body, labels }) {
  const safeTitle = String(title ?? "")
  const safeBody = String(body ?? "")
  const labelNames = normalizeLabels(labels)

  const isRfcByTitle = RFC_TITLE_RE.test(safeTitle)
  const isRfcByLabel = labelNames.includes("enhancement") || labelNames.includes("rfc")
  const kind = isRfcByTitle || isRfcByLabel ? "rfc" : "bug"
  const priority = detectPriority(safeTitle)
  const subItems = countSubItems(safeBody)
  const fileRefs = countUniqueFileRefs(safeBody)
  const size = classifySize(subItems)

  const flags = []
  const plusParts = safeTitle.split("+").filter((s) => s.trim().length > 0).length
  if (kind === "bug" && (subItems > 8 || plusParts >= 3)) {
    flags.push("bundle")
  }
  if (BUG_TITLE_RE.test(safeTitle) && isRfcByTitle) {
    flags.push("mixed")
  }
  if (kind === "bug" && !REPRO_RE.test(safeBody)) {
    flags.push("no-repro")
  }
  if (fileRefs === 0) {
    flags.push("no-anchor")
  }

  return {
    number: Number(number),
    title: safeTitle,
    kind,
    priority,
    subItems,
    fileRefs,
    size,
    flags,
  }
}

function compareByPriorityThenNumber(a, b) {
  const pa = PRIORITY_RANK[a.priority] ?? 2
  const pb = PRIORITY_RANK[b.priority] ?? 2
  if (pa !== pb) return pa - pb
  return a.number - b.number
}

/**
 * 按规则将分析结果装箱为串行批次计划。
 */
export function planBatches(analyses, { maxItems = DEFAULT_MAX_ITEMS } = {}) {
  const limit = Math.max(1, Number(maxItems) || DEFAULT_MAX_ITEMS)
  const bugs = [...analyses].filter((a) => a.kind === "bug").sort(compareByPriorityThenNumber)
  const rfcs = [...analyses].filter((a) => a.kind === "rfc").sort(compareByPriorityThenNumber)

  const bugBatches = []
  for (const item of bugs) {
    if (item.subItems > limit) {
      bugBatches.push({
        kind: "bug",
        items: [item],
        totalSubItems: item.subItems,
        needsSplit: true,
        note: `需拆分（单条 ${item.subItems} 子项 > 上限 ${limit}）`,
      })
      continue
    }

    const target = bugBatches.find((b) => !b.needsSplit && b.totalSubItems + item.subItems <= limit)
    if (target) {
      target.items.push(item)
      target.totalSubItems += item.subItems
    } else {
      bugBatches.push({
        kind: "bug",
        items: [item],
        totalSubItems: item.subItems,
        needsSplit: false,
        note: "",
      })
    }
  }

  const rfcBatches = rfcs.map((item) => ({
    kind: "rfc",
    items: [item],
    totalSubItems: item.subItems,
    needsSplit: item.subItems > limit,
    note: item.subItems > limit ? `RFC 仅做 MVP（需拆分，${item.subItems} > ${limit}）` : "RFC 单独一轮（仅做 MVP）",
  }))

  return [...bugBatches, ...rfcBatches].map((batch, idx) => ({
    batch: idx + 1,
    ...batch,
  }))
}

/**
 * 将分诊结果与批次计划渲染为 Markdown 报告。
 */
export function renderMarkdown(analyses, batches) {
  const lines = []
  lines.push("## Issue 分诊清单")
  lines.push("")
  lines.push("| # | 类型 | 优先级 | 规模 | 子项数 | 文件锚点 | 标记 | 标题 |")
  lines.push("|---:|---|---|---|---:|---:|---|---|")
  for (const item of analyses) {
    const flagsText = item.flags.length > 0 ? item.flags.join(", ") : "-"
    const safeTitle = item.title.replace(/\|/g, "\\|")
    lines.push(
      `| #${item.number} | ${item.kind} | ${item.priority} | ${item.size} | ${item.subItems} | ${item.fileRefs} | ${flagsText} | ${safeTitle} |`,
    )
  }

  lines.push("")
  lines.push("## 建议执行批次计划")
  lines.push("")
  if (batches.length === 0) {
    lines.push("（无待排期 Issue）")
    return lines.join("\n")
  }

  for (const b of batches) {
    const nums = b.items.map((i) => `#${i.number}`).join(", ")
    const splitTag = b.needsSplit ? " [需拆分]" : ""
    const noteSuffix = b.note ? ` — ${b.note}` : ""
    lines.push(`- **Batch ${b.batch}**（${b.kind}，合计 ${b.totalSubItems} 子项${splitTag}）：${nums}${noteSuffix}`)
  }

  return lines.join("\n")
}

function parseCliArgs(argv) {
  const opts = {
    numbers: [],
    state: null,
    limit: DEFAULT_LIMIT,
    maxItems: DEFAULT_MAX_ITEMS,
    json: false,
    repo: DEFAULT_REPO,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--json") opts.json = true
    else if (arg === "--state" && i + 1 < argv.length) {
      opts.state = argv[i + 1]
      i += 1
    } else if (arg.startsWith("--state=")) opts.state = arg.slice("--state=".length)
    else if (arg === "--limit" && i + 1 < argv.length) {
      opts.limit = Number(argv[i + 1]) || DEFAULT_LIMIT
      i += 1
    } else if (arg.startsWith("--limit=")) opts.limit = Number(arg.slice("--limit=".length)) || DEFAULT_LIMIT
    else if (arg === "--max-items" && i + 1 < argv.length) {
      opts.maxItems = Number(argv[i + 1]) || DEFAULT_MAX_ITEMS
      i += 1
    } else if (arg.startsWith("--max-items=")) {
      opts.maxItems = Number(arg.slice("--max-items=".length)) || DEFAULT_MAX_ITEMS
    } else if (arg === "--repo" && i + 1 < argv.length) {
      opts.repo = argv[i + 1]
      i += 1
    } else if (arg.startsWith("--repo=")) opts.repo = arg.slice("--repo=".length)
    else if (/^#?\d+$/.test(arg)) {
      opts.numbers.push(Number(arg.replace(/^#/, "")))
    }
  }
  return opts
}

function fetchIssuesFromGh(opts) {
  const fields = "number,title,body,labels,state"
  if (opts.numbers.length > 0) {
    return opts.numbers.map((num) => {
      const raw = execFileSync(
        "gh",
        ["issue", "view", String(num), "--repo", opts.repo, "--json", fields],
        { encoding: "utf8" },
      )
      return JSON.parse(raw)
    })
  }

  const state = opts.state ?? "open"
  const raw = execFileSync(
    "gh",
    [
      "issue",
      "list",
      "--repo",
      opts.repo,
      "--state",
      state,
      "--limit",
      String(opts.limit),
      "--json",
      fields,
    ],
    { encoding: "utf8" },
  )
  return JSON.parse(raw)
}

function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv)
  if (opts.numbers.length === 0 && !opts.state) {
    console.error(
      "用法: node scripts/issue-triage.mjs <编号...> | --state open [--limit 50] [--max-items 20] [--json] [--repo owner/name]",
    )
    process.exit(1)
  }

  const rawIssues = fetchIssuesFromGh(opts)
  const analyses = rawIssues.map(analyzeIssue)
  const batches = planBatches(analyses, { maxItems: opts.maxItems })

  if (opts.json) {
    console.log(JSON.stringify({ repo: opts.repo, maxItems: opts.maxItems, analyses, batches }, null, 2))
  } else {
    console.log(renderMarkdown(analyses, batches))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}
