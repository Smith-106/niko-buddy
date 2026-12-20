#!/usr/bin/env node
/**
 * check-complexity-ratchet.mjs — 圈复杂度与控制流嵌套深度「只降不升」棘轮门禁 (D5.2)
 *
 * 硬阈值（TS/TSX 生产代码，不含测试/生成物/声明文件）：
 *   - MAX_CYCLOMATIC_COMPLEXITY = 20
 *   - MAX_NESTING_DEPTH = 4
 *
 * 规则：
 *   1. 未超硬阈值的函数一律放行；即使曾登记于基线、如今缩减到阈值以下也直接放行。
 *   2. 超过硬阈值的函数必须在 scripts/complexity-ratchet-baseline.json 中有历史基线记录，
 *      且实测值 <= 基线值；任何新增超限或较基线增长均以非 0 退出拦截。
 *
 * 用法：
 *   node scripts/check-complexity-ratchet.mjs [--json]
 *   node scripts/check-complexity-ratchet.mjs --update-baseline
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"
import { isTsProductionFile } from "./check-size-ratchet.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

export const MAX_CYCLOMATIC_COMPLEXITY = 20
export const MAX_NESTING_DEPTH = 4
export const BASELINE_PATH = join(ROOT, "scripts", "complexity-ratchet-baseline.json")

const EXCLUDED_DIRS = new Set(["node_modules", ".git", "target", "dist"])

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

const toPosixRel = (rootDir, absPath) => relative(rootDir, absPath).split("\\").join("/")

function isNestedFunctionBoundary(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  )
}

function isNestingControlNode(node) {
  return (
    ts.isIfStatement(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isSwitchStatement(node) ||
    ts.isTryStatement(node)
  )
}

function isBranchingLogicalOperator(kind) {
  return (
    kind === ts.SyntaxKind.AmpersandAmpersandToken ||
    kind === ts.SyntaxKind.BarBarToken ||
    kind === ts.SyntaxKind.QuestionQuestionToken ||
    kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
    kind === ts.SyntaxKind.BarBarEqualsToken ||
    kind === ts.SyntaxKind.QuestionQuestionEqualsToken
  )
}

function measureFunctionMetrics(fnBody) {
  let complexity = 1
  let maxDepth = 0

  const walk = (node, depth) => {
    if (isNestedFunctionBoundary(node)) return

    if (
      ts.isIfStatement(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isCatchClause(node) ||
      ts.isConditionalExpression(node) ||
      ts.isCaseClause(node)
    ) {
      complexity += 1
    } else if (ts.isBinaryExpression(node) && isBranchingLogicalOperator(node.operatorToken.kind)) {
      complexity += 1
    }

    if (isNestingControlNode(node)) {
      const isElseIf =
        ts.isIfStatement(node) &&
        node.parent &&
        ts.isIfStatement(node.parent) &&
        node.parent.elseStatement === node
      const nextDepth = isElseIf ? depth : depth + 1
      if (nextDepth > maxDepth) maxDepth = nextDepth
      ts.forEachChild(node, (child) => walk(child, nextDepth))
      return
    }

    ts.forEachChild(node, (child) => walk(child, depth))
  }

  ts.forEachChild(fnBody, (child) => walk(child, 0))
  return { complexity, maxDepth }
}

/**
 * 扫描单个 TS/TSX 文件内全部具名函数/方法/变量赋值箭头函数的圈复杂度与最大嵌套深度。
 */
export function measureTsComplexity(source, relPath) {
  const scriptKind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKind)
  const complexity = {}
  const maxDepth = {}
  const keyCounts = new Map()
  const scopeStack = []

  const claimKey = (parts) => {
    const base = `${relPath}::${parts.join("/")}`
    const next = (keyCounts.get(base) ?? 0) + 1
    keyCounts.set(base, next)
    return next === 1 ? base : `${base}#${next}`
  }

  const unwrapFnInitializer = (node) => {
    let cur = node
    while (
      cur &&
      (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur))
    ) {
      cur = cur.expression
    }
    return cur && (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) ? cur : null
  }

  const recordFn = (name, body) => {
    scopeStack.push(name)
    const key = claimKey(scopeStack)
    const metrics = measureFunctionMetrics(body)
    complexity[key] = metrics.complexity
    maxDepth[key] = metrics.maxDepth
    ts.forEachChild(body, visit)
    scopeStack.pop()
  }

  const visit = (node) => {
    if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.name?.text) {
      scopeStack.push(node.name.text)
      ts.forEachChild(node, visit)
      scopeStack.pop()
      return
    }
    if (ts.isFunctionDeclaration(node) && node.body) {
      recordFn(node.name?.text ?? "default", node.body)
      return
    }
    if (ts.isMethodDeclaration(node) && node.body) {
      recordFn(node.name.getText(sf), node.body)
      return
    }
    if (ts.isConstructorDeclaration(node) && node.body) {
      recordFn("constructor", node.body)
      return
    }
    if (ts.isGetAccessorDeclaration(node) && node.body) {
      recordFn(`get ${node.name.getText(sf)}`, node.body)
      return
    }
    if (ts.isSetAccessorDeclaration(node) && node.body) {
      recordFn(`set ${node.name.getText(sf)}`, node.body)
      return
    }
    if (ts.isPropertyAssignment(node) && node.initializer) {
      const fnInit = unwrapFnInitializer(node.initializer)
      if (fnInit) {
        recordFn(node.name.getText(sf), fnInit.body)
        return
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const fnInit = unwrapFnInitializer(node.initializer)
      if (fnInit) {
        recordFn(node.name.text, fnInit.body)
        return
      }
    }
    if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isBlock(node.body)) {
      const cbLabel =
        ts.isFunctionExpression(node) && node.name?.text
          ? node.name.text
          : "<callback>"
      recordFn(cbLabel, node.body)
      return
    }
    ts.forEachChild(node, visit)
  }

  ts.forEachChild(sf, visit)
  return { complexity, maxDepth }
}

export function collectRepoComplexity(rootDir = ROOT) {
  const complexity = {}
  const maxDepth = {}
  let scannedFiles = 0
  const tsPaths = walkFiles(join(rootDir, "src"), (abs) => isTsProductionFile(toPosixRel(rootDir, abs))).sort()
  for (const abs of tsPaths) {
    scannedFiles += 1
    const relPath = toPosixRel(rootDir, abs)
    const res = measureTsComplexity(readFileSync(abs, "utf8"), relPath)
    Object.assign(complexity, res.complexity)
    Object.assign(maxDepth, res.maxDepth)
  }
  return { scannedFiles, complexity, maxDepth }
}

function sortObjectKeys(obj) {
  const out = {}
  for (const key of Object.keys(obj).sort()) out[key] = obj[key]
  return out
}

export function buildBaselineFromMeasurements(
  measured,
  limits = { maxComplexity: MAX_CYCLOMATIC_COMPLEXITY, maxDepth: MAX_NESTING_DEPTH },
) {
  const overComplexity = {}
  for (const [key, val] of Object.entries(measured.complexity ?? {})) {
    if (val > limits.maxComplexity) overComplexity[key] = val
  }
  const overDepth = {}
  for (const [key, val] of Object.entries(measured.maxDepth ?? {})) {
    if (val > limits.maxDepth) overDepth[key] = val
  }
  return {
    version: 2,
    limits: {
      maxComplexity: limits.maxComplexity,
      maxDepth: limits.maxDepth,
    },
    complexity: sortObjectKeys(overComplexity),
    maxDepth: sortObjectKeys(overDepth),
  }
}

export function validateComplexityRatchet(
  measured,
  baseline,
  limits = { maxComplexity: MAX_CYCLOMATIC_COMPLEXITY, maxDepth: MAX_NESTING_DEPTH },
) {
  const details = []
  const baseCC = baseline?.complexity && typeof baseline.complexity === "object" ? baseline.complexity : {}
  const baseDepth = baseline?.maxDepth && typeof baseline.maxDepth === "object" ? baseline.maxDepth : {}

  for (const [key, actual] of Object.entries(measured?.complexity ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (actual <= limits.maxComplexity) continue
    const baseVal = baseCC[key]
    if (typeof baseVal !== "number") {
      details.push(`新增高复杂度函数: ${key} CC=${actual} > 硬上限 ${limits.maxComplexity}（未登记于基线）`)
    } else if (actual > baseVal) {
      details.push(`圈复杂度棘轮回涨: ${key} CC=${actual} > 基线 ${baseVal}（只降不升）`)
    }
  }

  for (const [key, actual] of Object.entries(measured?.maxDepth ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (actual <= limits.maxDepth) continue
    const baseVal = baseDepth[key]
    if (typeof baseVal !== "number") {
      details.push(`新增深嵌套函数: ${key} depth=${actual} > 硬上限 ${limits.maxDepth}（未登记于基线）`)
    } else if (actual > baseVal) {
      details.push(`嵌套深度棘轮回涨: ${key} depth=${actual} > 基线 ${baseVal}（只降不升）`)
    }
  }

  return {
    ok: details.length === 0,
    violations: details,
    details,
    summary: {
      scannedFiles: measured?.scannedFiles ?? 0,
      scannedFunctions: Object.keys(measured?.complexity ?? {}).length,
      baselineComplexity: Object.keys(baseCC).length,
      baselineMaxDepth: Object.keys(baseDepth).length,
    },
  }
}

export function runComplexityRatchetCheck(
  rootDir = ROOT,
  baselinePath = join(rootDir, "scripts", "complexity-ratchet-baseline.json"),
) {
  if (!existsSync(baselinePath)) {
    const msg = `缺少复杂度棘轮基线文件: ${toPosixRel(rootDir, baselinePath)}`
    return {
      ok: false,
      violations: [msg],
      details: [msg],
      summary: { scannedFiles: 0, scannedFunctions: 0, baselineComplexity: 0, baselineMaxDepth: 0 },
    }
  }
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"))
  const measured = collectRepoComplexity(rootDir)
  return validateComplexityRatchet(measured, baseline)
}

export function main(argv = process.argv.slice(2)) {
  if (argv.includes("--update-baseline")) {
    const measured = collectRepoComplexity(ROOT)
    if (existsSync(BASELINE_PATH) && !argv.includes("--force-init")) {
      const existing = JSON.parse(readFileSync(BASELINE_PATH, "utf8"))
      const check = validateComplexityRatchet(measured, existing)
      if (!check.ok) {
        for (const line of check.details) {
          console.error(`[complexity-ratchet] FAIL (refusing baseline regression): ${line}`)
        }
        return 1
      }
    }
    const baseline = buildBaselineFromMeasurements(measured)
    mkdirSync(dirname(BASELINE_PATH), { recursive: true })
    writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`, "utf8")
    console.log(
      `[complexity-ratchet] baseline updated: CC>${MAX_CYCLOMATIC_COMPLEXITY}=${Object.keys(baseline.complexity).length}, depth>${MAX_NESTING_DEPTH}=${Object.keys(baseline.maxDepth).length}`,
    )
    return 0
  }

  const jsonOut = argv.includes("--json")
  const report = runComplexityRatchetCheck(ROOT, BASELINE_PATH)
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else if (report.ok) {
    console.log(
      `[complexity-ratchet] PASS: ${report.summary.scannedFiles} files / ${report.summary.scannedFunctions} functions checked (baseline CC>${MAX_CYCLOMATIC_COMPLEXITY}=${report.summary.baselineComplexity}, depth>${MAX_NESTING_DEPTH}=${report.summary.baselineMaxDepth})`,
    )
  } else {
    for (const line of report.details) console.error(`[complexity-ratchet] FAIL: ${line}`)
  }
  return report.ok ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}
