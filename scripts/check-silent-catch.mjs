#!/usr/bin/env node
/**
 * check-silent-catch.mjs — 生产代码静默捕获与裸 `catch` 棘轮门禁（R6-A05）
 *
 * 规则（基于 TypeScript 编译器 AST，仅扫描非测试、非声明 `src/` `.ts`/`.tsx`）：
 *   1. silentPromiseCatch：`.catch(fn)` 首参或 `.then(ok, errFn)` 次参为内联函数且体内部无显式观测
 *      （`throw` / `logger.(error|warn|info)` / `console.(error|warn|info)` / `toast.(error|warning|info)` /
 *      `recordGap|addGap|pushWarning|reportError|logError|onError|reject` / `(warnings|errors|gaps|failures|diagnostics).push`）。
 *   2. emptyTryCatch：`try {} catch ... {}` 中 `catch` 块语句数为 0。
 *   3. bareTryCatchFallback：无绑定变量 `catch { ... }` 有语句但缺少上述显式观测。
 *   4. `SILENT_CATCH_ZERO_ANCHOR_FILES` 中所有锚点文件必须严格保持 0 命中；全仓仅允许单调下降（只减不增）。
 *
 * 用法：
 *   node scripts/check-silent-catch.mjs [--json]
 *   node scripts/check-silent-catch.mjs --write-baseline [--allow-dirty-anchors]
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
export const BASELINE_REL_PATH = "scripts/silent-catch-baseline.json"
const EXCLUDED_DIRS = new Set(["node_modules", ".git", "target", "dist"])

const toPosixRel = (rootDir, absPath) => relative(rootDir, absPath).split("\\").join("/")

export const SILENT_CATCH_ZERO_ANCHOR_FILES = new Set([
  "src/App.tsx",
  "src/components/editor/file-preview.tsx",
  "src/components/settings/settings-view.tsx",
  "src/lib/scheduled-import.ts",
  "src/lib/novel/campaign-runner.ts",
  "src/lib/novel/accept-draft-with-ingest.ts",
  "src/lib/novel/agent-tools.ts",
  "src/lib/novel/deep-chapter-finalization.ts",
  "src/lib/novel/deep-chapter-continuity.ts",
  "src/lib/novel/deep-chapter-context-assembly.ts",
  "src/lib/graph-relevance.ts",
  "src/lib/trash.ts",
  "src/lib/agent/capability-trace-store.ts",
  "src/lib/web-search.ts",
  "src/lib/composition-root.ts",
  "src/lib/novel/search-adapter-helpers.ts",
  "src/components/novel/de-ai-skill-editor.tsx",
  "src/components/novel/director-view.tsx",
  "src/components/project/welcome-screen.tsx",
  "src/lib/novel/search-adapter.ts",
  "src/lib/mcp/agent-consumer.ts",
  "src/lib/novel/main-control.ts",
  "src/lib/novel/chapter-import.ts",
  "src/lib/novel/document-quality-gate.ts",
  "src/components/layout/use-unsaved-close-guard.ts",
  "src/components/settings/sections/mcp-section.tsx",
  "src/lib/novel/context-data-sources.ts",
  "src/lib/novel/context-engine.ts",
  "src/lib/novel/context-engine-temporal.ts",
  "src/lib/project-store.ts",
  "src/lib/novel/story-simulation/story-extractor.ts",
  "src/lib/novel/story-simulation/framework-store.ts",
  "src/lib/llm-stream-parsers.ts",
  "src/lib/embedding.ts",
  "src/lib/claude-cli-transport.ts",
  "src/lib/doctor-extras.ts",
  "src/lib/novel/context-retrieval.ts",
  "src/lib/mcp/adapter.ts",
  "src/lib/mcp/atomic-read-tools-character.ts",
  "src/lib/mcp/atomic-read-tools-outline.ts",
  "src/lib/mcp/atomic-read-tools-search.ts",
  "src/lib/mcp/atomic-read-tools-shared.ts",
  "src/lib/mcp/atomic-read-tools.ts",
  "src/lib/mcp/config.ts",
  "src/lib/mcp/context-inspection-prepare-params.ts",
  "src/lib/mcp/context-inspection-prepare.ts",
  "src/lib/mcp/context-inspection-projection.ts",
  "src/lib/mcp/context-inspection.ts",
  "src/lib/mcp/deduction-read-tools.ts",
  "src/lib/mcp/draft-actions.ts",
  "src/lib/mcp/draft-patch-tool.ts",
  "src/lib/mcp/draft-record-review-tool.ts",
  "src/lib/mcp/mechanical-gate.ts",
  "src/lib/mcp/phase3-read-tools-diff.ts",
  "src/lib/mcp/phase3-read-tools-health.ts",
  "src/lib/mcp/phase3-read-tools-shared.ts",
  "src/lib/mcp/phase3-read-tools.ts",
  "src/lib/mcp/pipeline-tasks.ts",
  "src/lib/mcp/planning-write-parsers.ts",
  "src/lib/mcp/planning-write-tools.ts",
  "src/lib/mcp/real-connector.ts",
  "src/lib/mcp/remote-transport.ts",
  "src/lib/mcp/runtime.ts",
  "src/lib/mcp/settings-catalog.ts",
  "src/lib/mcp/settings-writers.ts",
  "src/lib/mcp/skills-read-tools.ts",
  "src/lib/mcp/state-bridge-handlers.ts",
  "src/lib/mcp/state-bridge-ops.ts",
  "src/lib/mcp/state-bridge-rules.ts",
  "src/lib/mcp/state-bridge-types.ts",
  "src/lib/mcp/state-bridge.ts",
  "src/lib/mcp/stdio-audit-guard.ts",
  "src/lib/mcp/types.ts",
  "src/lib/mcp/workflow-draft-shared.ts",
  "src/lib/mcp/workflow-draft-tools.ts",
  "src/lib/mcp/workflow-next-tool.ts",
  "src/lib/mcp/workflow-settle-arc-tool.ts",
  "src/lib/mcp/transport/json-rpc.ts",
  "src/lib/mcp/transport/remote.ts",
  "src/lib/mcp/transport/stdio.ts",
  "src/components/novel/use-antigravity-acp-actions.ts",
  "src/components/novel/antigravity-acp-action-helpers.ts",
  "src/components/novel/chapter-selection-panel.tsx",
  "src/lib/novel/accept-draft-training-rules.ts",
])

const OBSERVABLE_CALL_RE =
  /^(?:logger\.(?:error|warn|info)|console\.(?:error|warn|info)|toast\.(?:error|warning|info)|(?:[A-Za-z_$][\w$]*\.)*(?:recordGap|addGap|pushWarning|reportError|logError|onError|reject)|(?:[A-Za-z_$][\w$]*\.)*(?:warnings|errors|gaps|failures|diagnostics)\.push)$/

export function isSilentCatchTargetFile(relPath) {
  const norm = relPath.split("\\").join("/")
  if (!norm.startsWith("src/")) return false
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

function isNestedBoundaryNode(node, rootNode) {
  if (node === rootNode) return false
  return (
    ts.isCatchClause(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  )
}

/**
 * 检查当前捕获处理体（不跨入更深层嵌套 CatchClause 或函数定义）是否具备显式错误观测。
 */
export function hasErrorObservability(rootNode, sf) {
  let observed = false
  const visit = (node) => {
    if (observed) return
    if (isNestedBoundaryNode(node, rootNode)) return
    if (ts.isThrowStatement(node)) {
      observed = true
      return
    }
    if (ts.isCallExpression(node)) {
      const calleeText = node.expression
        .getText(sf)
        .replace(/\?\./g, ".")
        .replace(/\s+/g, "")
      if (OBSERVABLE_CALL_RE.test(calleeText)) {
        observed = true
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(rootNode)
  return observed
}

/**
 * 基于 TS Compiler AST 扫描单个源码文件中的 3 类静默捕获。
 */
export function inspectSourceSilentCatches(relPath, content) {
  const scriptKind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind)

  let silentPromiseCatch = 0
  let emptyTryCatch = 0
  let bareTryCatchFallback = 0
  const hits = []

  const pushHit = (kind, node) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    hits.push({ kind, line: line + 1 })
  }

  const inspectHandlerFn = (fnNode) => {
    if (!ts.isArrowFunction(fnNode) && !ts.isFunctionExpression(fnNode)) return
    if (!hasErrorObservability(fnNode.body, sf)) {
      silentPromiseCatch += 1
      pushHit("silentPromiseCatch", fnNode)
    }
  }

  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const methodName = node.expression.name.text
      if (methodName === "catch" && node.arguments.length >= 1) {
        inspectHandlerFn(node.arguments[0])
      } else if (methodName === "then" && node.arguments.length >= 2) {
        inspectHandlerFn(node.arguments[1])
      }
    } else if (ts.isCatchClause(node)) {
      if (node.block.statements.length === 0) {
        emptyTryCatch += 1
        pushHit("emptyTryCatch", node)
      } else if (!node.variableDeclaration && !hasErrorObservability(node.block, sf)) {
        bareTryCatchFallback += 1
        pushHit("bareTryCatchFallback", node)
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  hits.sort((a, b) => a.line - b.line || a.kind.localeCompare(b.kind))

  return {
    silentPromiseCatch,
    emptyTryCatch,
    bareTryCatchFallback,
    total: silentPromiseCatch + emptyTryCatch + bareTryCatchFallback,
    hits,
  }
}

/**
 * 扫描 `<root>/src` 下所有目标 TS/TSX 生产文件中的静默捕获分布。
 */
export function measureSilentCatches(rootDir = ROOT) {
  const srcDir = join(rootDir, "src")
  const paths = walkFiles(srcDir, (abs) => isSilentCatchTargetFile(toPosixRel(rootDir, abs))).sort()
  const rawFiles = {}
  const categories = {
    silentPromiseCatch: 0,
    emptyTryCatch: 0,
    bareTryCatchFallback: 0,
  }
  let total = 0

  for (const abs of paths) {
    const relPath = toPosixRel(rootDir, abs)
    const content = readFileSync(abs, "utf8")
    const inspected = inspectSourceSilentCatches(relPath, content)
    if (inspected.total > 0) {
      rawFiles[relPath] = inspected.total
      categories.silentPromiseCatch += inspected.silentPromiseCatch
      categories.emptyTryCatch += inspected.emptyTryCatch
      categories.bareTryCatchFallback += inspected.bareTryCatchFallback
      total += inspected.total
    }
  }

  return {
    scannedFiles: paths.length,
    total,
    categories,
    files: sortObjectKeys(rawFiles),
  }
}

/**
 * 纯校验函数：锚点必须严格为 0，且其余文件与总量仅允许单调下降。
 */
export function validateSilentCatchRatchet(
  actual,
  baseline,
  anchorFiles = SILENT_CATCH_ZERO_ANCHOR_FILES,
) {
  const details = []
  const decreased = []
  const actualFiles = actual?.files && typeof actual.files === "object" ? actual.files : {}
  const baseFiles = baseline?.files && typeof baseline.files === "object" ? baseline.files : {}
  const actualTotal = typeof actual?.total === "number" ? actual.total : 0
  const baseTotal = typeof baseline?.total === "number" ? baseline.total : 0

  for (const anchor of [...anchorFiles].sort()) {
    const anchorCount = actualFiles[anchor] ?? 0
    if (anchorCount > 0) {
      details.push(`零容忍锚点文件存在静默捕获: ${anchor} = ${anchorCount} 处（必须保持 0）`)
    }
  }

  const allKeys = new Set([...Object.keys(actualFiles), ...Object.keys(baseFiles)])
  for (const file of [...allKeys].sort()) {
    const actualCount = actualFiles[file] ?? 0
    const baseCount = baseFiles[file]

    if (typeof baseCount !== "number") {
      if (actualCount > 0 && !anchorFiles.has(file)) {
        details.push(`新增静默捕获文件: ${file} = ${actualCount} 处（基线无记录，只减不增）`)
      }
      continue
    }

    if (actualCount > baseCount) {
      details.push(`静默捕获增长: ${file} = ${actualCount} 处 > 基线 ${baseCount} 处（只减不增）`)
    } else if (actualCount < baseCount) {
      decreased.push(
        `静默捕获减少: ${file} = ${actualCount} 处 < 基线 ${baseCount} 处（可执行 --write-baseline 收紧）`,
      )
    }
  }

  if (actualTotal > baseTotal) {
    details.push(`静默捕获总数回涨: 实测 ${actualTotal} 处 > 基线 ${baseTotal} 处（只减不增）`)
  } else if (actualTotal < baseTotal) {
    decreased.push(
      `静默捕获总数下降: 实测 ${actualTotal} 处 < 基线 ${baseTotal} 处（可执行 --write-baseline 收紧）`,
    )
  }

  return {
    ok: details.length === 0,
    details,
    decreased,
  }
}

/**
 * 执行仓库级静默捕获 AST 棘轮检查。
 */
export function runSilentCatchCheck(
  rootDir = ROOT,
  baselinePath = join(rootDir, BASELINE_REL_PATH),
  anchorFiles = SILENT_CATCH_ZERO_ANCHOR_FILES,
) {
  if (!existsSync(baselinePath)) {
    const missingMsg = `缺少静默捕获棘轮基线文件: ${toPosixRel(rootDir, baselinePath)}`
    return {
      ok: false,
      details: [missingMsg],
      decreased: [],
      summary: {
        scannedFiles: 0,
        total: 0,
        baselineTotal: 0,
        files: 0,
        anchorCount: anchorFiles.size,
        categories: { silentPromiseCatch: 0, emptyTryCatch: 0, bareTryCatchFallback: 0 },
      },
    }
  }

  const missingAnchorDetails = findMissingAnchorDetails(rootDir, anchorFiles)

  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"))
  const actual = measureSilentCatches(rootDir)
  const validation = validateSilentCatchRatchet(actual, baseline, anchorFiles)
  const details = [...validation.details, ...missingAnchorDetails]

  return {
    ok: details.length === 0,
    details,
    decreased: validation.decreased,
    summary: {
      scannedFiles: actual.scannedFiles,
      total: actual.total,
      baselineTotal: typeof baseline?.total === "number" ? baseline.total : 0,
      files: Object.keys(actual.files).length,
      anchorCount: anchorFiles.size,
      categories: actual.categories,
    },
  }
}

export function findMissingAnchorDetails(rootDir, anchorFiles = SILENT_CATCH_ZERO_ANCHOR_FILES) {
  return [...anchorFiles]
    .sort()
    .filter((anchor) => !existsSync(join(rootDir, anchor)))
    .map((anchor) => `零容忍锚点文件不存在（幽灵路径）: ${anchor}`)
}

export function buildSilentCatchBaselinePayload(measured, anchorFiles = SILENT_CATCH_ZERO_ANCHOR_FILES) {
  return {
    version: 1,
    total: measured.total,
    categories: measured.categories,
    zeroAnchorFiles: [...anchorFiles].sort(),
    files: sortObjectKeys(measured.files ?? {}),
  }
}

export function main(
  argv = process.argv.slice(2),
  rootDir = ROOT,
  anchorFiles = SILENT_CATCH_ZERO_ANCHOR_FILES,
) {
  const baselinePath = join(rootDir, BASELINE_REL_PATH)

  if (argv.includes("--write-baseline")) {
    const missingAnchorDetails = findMissingAnchorDetails(rootDir, anchorFiles)
    if (missingAnchorDetails.length > 0) {
      for (const line of missingAnchorDetails) console.error(`[silent-catch-ratchet] FAIL: ${line}`)
      console.error("[silent-catch-ratchet] 拒绝写入基线：检测到不存在的幽灵零容忍锚点路径。")
      return 1
    }

    const allowDirtyAnchors = argv.includes("--allow-dirty-anchors")
    const actual = measureSilentCatches(rootDir)

    if (!allowDirtyAnchors) {
      const anchorViolations = []
      for (const anchor of [...anchorFiles].sort()) {
        const count = actual.files[anchor] ?? 0
        if (count > 0) anchorViolations.push(`${anchor} (${count})`)
      }
      if (anchorViolations.length > 0) {
        console.error(
          `[silent-catch-ratchet] 拒绝写入基线：以下锚点文件仍有静默捕获: ${anchorViolations.join(", ")}`,
        )
        return 1
      }
    }

    if (existsSync(baselinePath)) {
      const existing = JSON.parse(readFileSync(baselinePath, "utf8"))
      const anchorSet = allowDirtyAnchors ? new Set() : anchorFiles
      const validation = validateSilentCatchRatchet(actual, existing, anchorSet)
      if (!validation.ok) {
        for (const line of validation.details) console.error(`[silent-catch-ratchet] FAIL: ${line}`)
        console.error("[silent-catch-ratchet] 拒绝写入基线：检测到静默捕获只减不增回退。")
        return 1
      }
    }

    const payload = buildSilentCatchBaselinePayload(actual, anchorFiles)
    mkdirSync(dirname(baselinePath), { recursive: true })
    writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
    console.log(
      `[silent-catch-ratchet] baseline written: total=${payload.total}, files=${Object.keys(payload.files).length}, anchors=${payload.zeroAnchorFiles.length}`,
    )
    return 0
  }

  const jsonOut = argv.includes("--json")
  const report = runSilentCatchCheck(rootDir, baselinePath)
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else if (report.ok) {
    console.log(
      `[silent-catch-ratchet] PASS: total=${report.summary.total}/${report.summary.baselineTotal} across ${report.summary.files} files (${report.summary.anchorCount} zero anchors)`,
    )
    for (const tip of report.decreased) console.log(`[silent-catch-ratchet] INFO: ${tip}`)
  } else {
    for (const line of report.details) console.error(`[silent-catch-ratchet] FAIL: ${line}`)
  }
  return report.ok ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}
