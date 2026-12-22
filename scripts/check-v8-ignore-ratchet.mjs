#!/usr/bin/env node
/**
 * check-v8-ignore-ratchet.mjs — `v8 ignore` 跳过标记「只减不增」棘轮门禁
 *
 * 规则：
 *   1. 递归扫描 src/ 下所有非测试、非声明的 .ts/.tsx 文件，仅在真实注释（单行、块级与 JSX 注释）
 *      内按 `/(?:v8|c8|istanbul)\s+ignore/g` 统计出现次数（跳过字符串/模板/正则字面量与 JSX 文本；start / stop / next 各计 1 次）。
 *   2. 任意已有文件的 v8 ignore 次数超过基线、新增带 v8 ignore 的文件、或全局总数超过基线，
 *      均判定失败（只减不增）。
 *   3. 除闭合标记 `v8 ignore stop` 外，每条 `v8 ignore` 均须附带技术理由（如 `v8 ignore next -- <reason>`）；
 *      禁止新增任何无理由 `v8 ignore`（unreasonedTotal / unreasonedFiles 同样执行只减不增棘轮）。
 *   4. 次数下降不失败，记录到 decreased 并提示可通过 `--write-baseline` 收紧基线。
 *
 * 用法：
 *   node scripts/check-v8-ignore-ratchet.mjs [--json]
 *   node scripts/check-v8-ignore-ratchet.mjs --write-baseline
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
export const BASELINE_REL_PATH = "scripts/v8-ignore-baseline.json"
const EXCLUDED_DIRS = new Set(["node_modules", ".git", "target", "dist"])
const COMMENT_RE = /(?:\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)/g
const V8_IGNORE_DIRECTIVE_RE = /(?:v8|c8|istanbul)\s+ignore(?:\s+(next|start|stop|file|if))?([^\r\n]*)/g
const REASON_SEPARATOR_RE = /^(?:--|—|:)\s*\S/

const toPosixRel = (rootDir, absPath) => relative(rootDir, absPath).split("\\").join("/")

export function isV8IgnoreTargetFile(relPath) {
  const norm = relPath.split("\\").join("/")
  if (!/\.(ts|tsx)$/.test(norm)) return false
  if (/\.d\.ts$/.test(norm)) return false
  if (/\.(spec|test)\.[cm]?[jt]sx?$/.test(norm)) return false
  return true
}

function walkFiles(dir, predicate, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    if (EXCLUDED_DIRS.has(entry)) continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walkFiles(full, predicate, out)
    else if (predicate(full)) out.push(full)
  }
  return out
}

function sortObjectKeys(obj) {
  const out = {}
  for (const key of Object.keys(obj).sort()) out[key] = obj[key]
  return out
}

/**
 * 统计 TS/TSX 源码中真实注释内的 `v8 ignore` 总数及缺失 `-- <reason>` 理由的条数。
 *
 * 先通过 TypeScript AST 屏蔽字符串、模板静态片段、正则字面量与 JSX 文本，
 * 避免字面量中的 `v8 ignore` 伪注释被误计，同时完整保留单行/块级注释、
 * 模板插值 `${...}` 内注释与 JSX 注释。
 */
export function inspectV8IgnoresInSource(content, fileName = "file.ts") {
  if (!/(?:v8|c8|istanbul)\s+ignore/.test(content)) return { total: 0, unreasoned: 0 }
  const scriptKind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sourceFile = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, false, scriptKind)
  const maskSpans = []

  const visit = (node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isRegularExpressionLiteral(node) ||
      ts.isJsxText(node)
    ) {
      const start = node.getStart(sourceFile)
      const end = node.getEnd()
      if (end > start) maskSpans.push([start, end])
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)

  let masked = content
  if (maskSpans.length > 0) {
    maskSpans.sort((a, b) => a[0] - b[0])
    let cursor = 0
    const parts = []
    for (const [start, end] of maskSpans) {
      if (start < cursor) continue
      parts.push(content.slice(cursor, start))
      parts.push(content.slice(start, end).replace(/[^\r\n]/g, " "))
      cursor = end
    }
    parts.push(content.slice(cursor))
    masked = parts.join("")
  }

  let total = 0
  let unreasoned = 0
  COMMENT_RE.lastIndex = 0
  let match
  while ((match = COMMENT_RE.exec(masked)) !== null) {
    const commentText = match[0]
    V8_IGNORE_DIRECTIVE_RE.lastIndex = 0
    let directive
    while ((directive = V8_IGNORE_DIRECTIVE_RE.exec(commentText)) !== null) {
      total += 1
      const kind = directive[1] ?? ""
      if (kind === "stop") continue
      const tail = (directive[2] ?? "")
        .replace(/\*\/[\s\S]*$/, "")
        .trim()
        .replace(/^\d+\s*/, "")
      if (!REASON_SEPARATOR_RE.test(tail)) {
        unreasoned += 1
      }
    }
  }
  return { total, unreasoned }
}

/**
 * 统计 TS/TSX 源码中真实注释内的 `v8 ignore` 出现次数。
 */
export function countV8IgnoresInSource(content, fileName = "file.ts") {
  return inspectV8IgnoresInSource(content, fileName).total
}

/**
 * 扫描 `<root>/src` 下所有目标 TS/TSX 文件中的 `v8 ignore` 出现次数及无理由条数。
 */
export function measureV8Ignores(rootDir = ROOT) {
  const srcDir = join(rootDir, "src")
  const paths = walkFiles(srcDir, (abs) => isV8IgnoreTargetFile(toPosixRel(rootDir, abs))).sort()
  const rawFiles = {}
  const rawUnreasonedFiles = {}
  let total = 0
  let unreasonedTotal = 0

  for (const abs of paths) {
    const relPath = toPosixRel(rootDir, abs)
    const content = readFileSync(abs, "utf8")
    const inspected = inspectV8IgnoresInSource(content, relPath)
    if (inspected.total > 0) {
      rawFiles[relPath] = inspected.total
      total += inspected.total
    }
    if (inspected.unreasoned > 0) {
      rawUnreasonedFiles[relPath] = inspected.unreasoned
      unreasonedTotal += inspected.unreasoned
    }
  }

  return {
    total,
    files: sortObjectKeys(rawFiles),
    unreasonedTotal,
    unreasonedFiles: sortObjectKeys(rawUnreasonedFiles),
  }
}

/**
 * 纯校验函数：对比实测与基线，拦截任何单文件增长、新文件引入、总数回涨或新增无理由 v8 ignore。
 */
export function validateV8IgnoreRatchet(actual, baseline) {
  const details = []
  const decreased = []
  const actualFiles = actual?.files && typeof actual.files === "object" ? actual.files : {}
  const baseFiles = baseline?.files && typeof baseline.files === "object" ? baseline.files : {}
  const actualTotal = typeof actual?.total === "number" ? actual.total : 0
  const baseTotal = typeof baseline?.total === "number" ? baseline.total : 0

  const allKeys = new Set([...Object.keys(actualFiles), ...Object.keys(baseFiles)])
  for (const file of [...allKeys].sort()) {
    const actualCount = actualFiles[file] ?? 0
    const baseCount = baseFiles[file]

    if (typeof baseCount !== "number") {
      if (actualCount > 0) {
        details.push(`新增 v8 ignore 标记: ${file} = ${actualCount} 处（基线无记录，只减不增）`)
      }
      continue
    }

    if (actualCount > baseCount) {
      details.push(`v8 ignore 标记增长: ${file} = ${actualCount} 处 > 基线 ${baseCount} 处（只减不增）`)
    } else if (actualCount < baseCount) {
      decreased.push(
        `v8 ignore 标记减少: ${file} = ${actualCount} 处 < 基线 ${baseCount} 处（可执行 --write-baseline 收紧）`,
      )
    }
  }

  if (actualTotal > baseTotal) {
    details.push(`v8 ignore 总数回涨: 实测 ${actualTotal} 处 > 基线 ${baseTotal} 处（只减不增）`)
  } else if (actualTotal < baseTotal) {
    decreased.push(
      `v8 ignore 总数下降: 实测 ${actualTotal} 处 < 基线 ${baseTotal} 处（可执行 --write-baseline 收紧）`,
    )
  }

  // 无理由 v8 ignore 棘轮（仅允许下降或持平；新增无理由一律阻断）
  const actualUnreasonedFiles = actual?.unreasonedFiles && typeof actual.unreasonedFiles === "object"
    ? actual.unreasonedFiles
    : {}
  const baseUnreasonedFiles = baseline?.unreasonedFiles && typeof baseline.unreasonedFiles === "object"
    ? baseline.unreasonedFiles
    : {}
  const actualUnreasonedTotal = typeof actual?.unreasonedTotal === "number" ? actual.unreasonedTotal : 0
  const hasBaselineUnreasoned = typeof baseline?.unreasonedTotal === "number"
  const baseUnreasonedTotal = hasBaselineUnreasoned ? baseline.unreasonedTotal : 0

  const allUnreasonedKeys = new Set([
    ...Object.keys(actualUnreasonedFiles),
    ...Object.keys(baseUnreasonedFiles),
  ])
  for (const file of [...allUnreasonedKeys].sort()) {
    const actualCount = actualUnreasonedFiles[file] ?? 0
    const baseCount = baseUnreasonedFiles[file] ?? 0
    if (actualCount > baseCount) {
      details.push(
        `禁止新增无理由 v8 ignore 标记: ${file} = ${actualCount} 处 > 基线 ${baseCount} 处（请补充 \`-- <reason>\` 说明不可达/防御原因或通过单测消除）`,
      )
    } else if (actualCount < baseCount) {
      decreased.push(
        `无理由 v8 ignore 减少: ${file} = ${actualCount} 处 < 基线 ${baseCount} 处（可执行 --write-baseline 收紧）`,
      )
    }
  }

  if (actualUnreasonedTotal > baseUnreasonedTotal) {
    details.push(
      `无理由 v8 ignore 总数回涨: 实测 ${actualUnreasonedTotal} 处 > 基线 ${baseUnreasonedTotal} 处（禁止新增无理由豁免）`,
    )
  } else if (hasBaselineUnreasoned && actualUnreasonedTotal < baseUnreasonedTotal) {
    decreased.push(
      `无理由 v8 ignore 总数下降: 实测 ${actualUnreasonedTotal} 处 < 基线 ${baseUnreasonedTotal} 处（可执行 --write-baseline 收紧）`,
    )
  }

  return {
    ok: details.length === 0,
    details,
    decreased,
  }
}

/**
 * 执行仓库级 v8 ignore 棘轮检查。
 */
export function runV8IgnoreRatchetCheck(rootDir = ROOT, baselinePath = join(rootDir, BASELINE_REL_PATH)) {
  if (!existsSync(baselinePath)) {
    const missingMsg = `缺少 v8 ignore 棘轮基线文件: ${toPosixRel(rootDir, baselinePath)}`
    return {
      ok: false,
      details: [missingMsg],
      decreased: [],
      summary: { total: 0, baselineTotal: 0, files: 0, unreasonedTotal: 0, baselineUnreasonedTotal: 0 },
    }
  }

  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"))
  const actual = measureV8Ignores(rootDir)
  const validation = validateV8IgnoreRatchet(actual, baseline)

  return {
    ok: validation.ok,
    details: validation.details,
    decreased: validation.decreased,
    summary: {
      total: actual.total,
      baselineTotal: typeof baseline?.total === "number" ? baseline.total : 0,
      files: Object.keys(actual.files).length,
      unreasonedTotal: actual.unreasonedTotal,
      baselineUnreasonedTotal: typeof baseline?.unreasonedTotal === "number" ? baseline.unreasonedTotal : 0,
    },
  }
}

export function buildV8IgnoreBaselinePayload(measured) {
  return {
    version: 2,
    total: measured.total,
    unreasonedTotal: measured.unreasonedTotal ?? 0,
    files: sortObjectKeys(measured.files ?? {}),
    unreasonedFiles: sortObjectKeys(measured.unreasonedFiles ?? {}),
  }
}

export function main(argv = process.argv.slice(2), rootDir = ROOT) {
  const baselinePath = join(rootDir, BASELINE_REL_PATH)

  if (argv.includes("--write-baseline")) {
    const actual = measureV8Ignores(rootDir)
    if (existsSync(baselinePath)) {
      const existing = JSON.parse(readFileSync(baselinePath, "utf8"))
      // 首次从 version 1 升级到 version 2 时（旧基线未记录 unreasonedTotal），允许收紧写入 unreasoned 基线
      const comparisonBaseline = typeof existing?.unreasonedTotal === "number"
        ? existing
        : { ...existing, unreasonedTotal: actual.unreasonedTotal, unreasonedFiles: actual.unreasonedFiles }
      const validation = validateV8IgnoreRatchet(actual, comparisonBaseline)
      if (!validation.ok) {
        for (const line of validation.details) console.error(`[v8-ignore-ratchet] FAIL: ${line}`)
        console.error("[v8-ignore-ratchet] 拒绝写入基线：检测到 v8 ignore 只减不增回退。")
        return 1
      }
    }
    const payload = buildV8IgnoreBaselinePayload(actual)
    mkdirSync(dirname(baselinePath), { recursive: true })
    writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
    console.log(
      `[v8-ignore-ratchet] baseline written: total=${payload.total}, unreasoned=${payload.unreasonedTotal}, files=${Object.keys(payload.files).length}`,
    )
    return 0
  }

  const jsonOut = argv.includes("--json")
  const report = runV8IgnoreRatchetCheck(rootDir, baselinePath)
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else if (report.ok) {
    console.log(
      `[v8-ignore-ratchet] PASS: total=${report.summary.total}/${report.summary.baselineTotal}, unreasoned=${report.summary.unreasonedTotal}/${report.summary.baselineUnreasonedTotal} across ${report.summary.files} files`,
    )
    for (const tip of report.decreased) console.log(`[v8-ignore-ratchet] INFO: ${tip}`)
  } else {
    for (const line of report.details) console.error(`[v8-ignore-ratchet] FAIL: ${line}`)
  }
  return report.ok ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}
