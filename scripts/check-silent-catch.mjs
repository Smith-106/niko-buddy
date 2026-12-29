#!/usr/bin/env node
/**
 * check-silent-catch.mjs — 生产代码静默捕获与裸 `catch` 棘轮门禁（R6-A05）
 *
 * 规则（基于 TypeScript 编译器 AST，仅扫描非测试、非声明、非 `src/test-helpers/` 的 `src/` `.ts`/`.tsx`）：
 *   1. silentPromiseCatch：`.catch(fn)` 首参或 `.then(ok, errFn)` 次参为内联函数且体内部无显式观测
 *      （`throw` / `logger.(error|warn|info)` / `console.(error|warn|info)` / `toast.(error|warning|info)` /
 *      `recordGap|addGap|pushWarning|reportError|logError|onError|reject` / `(warnings|errors|gaps|failures|diagnostics).push`）。
 *   2. emptyTryCatch：`try {} catch ... {}` 中 `catch` 块语句数为 0。
 *   3. bareTryCatchFallback：无绑定变量 `catch { ... }` 有语句但缺少上述显式观测。
 *   4. unusedBoundCatch（全仓强制为 0）：带绑定变量 `catch (err) { ... }` 无显式观测且绑定变量未被实际消费
 *      （未引用、仅 `err;` 或仅 `void err` 丢弃），全面封堵通过添加未使用 `(_err)` 绕过 `bareTryCatchFallback` 的漏洞；
 *      另导出 `inspectBoundSilentCatches` 供审计 `unusedBoundCatch` 与 `unobservedBoundCatch`。
 *   5. `SILENT_CATCH_ZERO_ANCHOR_FILES` 中所有锚点文件必须严格保持 0 命中（含 `unusedBoundCatch = 0`）；全仓仅允许单调下降（只减不增）。
 *
 * 用法：
 *   node scripts/check-silent-catch.mjs [--json]
 *   node scripts/check-silent-catch.mjs --write-baseline [--allow-dirty-anchors]
 *   node scripts/check-silent-catch.mjs --shrink-baseline
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
export const BASELINE_REL_PATH = "scripts/silent-catch-baseline.json"
export const BOUND_BASELINE_REL_PATH = "scripts/silent-catch-bound-baseline.json"
const EXCLUDED_DIRS = new Set(["node_modules", ".git", "target", "dist"])

const toPosixRel = (rootDir, absPath) => relative(rootDir, absPath).split("\\").join("/")

export const SILENT_CATCH_ZERO_ANCHOR_FILES = new Set([
  "src/App.tsx",
  "src/components/editor/file-preview.tsx",
  "src/components/settings/settings-view.tsx",
  "src/lib/scheduled-import.ts",
  "src/lib/novel/chapter/accept-draft-with-ingest.ts",
  "src/lib/novel/agent-tools.ts",
  "src/lib/novel/chapter/deep-chapter-finalization.ts",
  "src/lib/novel/chapter/deep-chapter-continuity.ts",
  "src/lib/novel/chapter/deep-chapter-context-assembly.ts",
  "src/lib/graph-relevance.ts",
  "src/lib/trash.ts",
  "src/lib/agent/capability-trace-store.ts",
  "src/lib/web-search.ts",
  "src/lib/composition-root.ts",
  "src/lib/novel/context/search-adapter-helpers.ts",
  "src/components/novel/de-ai-skill-editor.tsx",
  "src/components/novel/director-view.tsx",
  "src/components/project/welcome-screen.tsx",
  "src/lib/novel/context/search-adapter.ts",
  "src/lib/mcp/agent-consumer.ts",
  "src/lib/novel/control-plane/main-control.ts",
  "src/lib/novel/chapter/chapter-import.ts",
  "src/lib/novel/review/document-quality-gate.ts",
  "src/components/layout/use-unsaved-close-guard.ts",
  "src/components/settings/sections/mcp-section.tsx",
  "src/lib/novel/context/context-data-sources.ts",
  "src/lib/novel/context/context-engine.ts",
  "src/lib/novel/context/context-engine-temporal.ts",
  "src/lib/project-store.ts",
  "src/lib/llm-stream-parsers.ts",
  "src/lib/embedding.ts",
  "src/lib/claude-cli-transport.ts",
  "src/lib/doctor-extras.ts",
  "src/lib/novel/context/context-retrieval.ts",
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
  "src/lib/novel/chapter/accept-draft-training-rules.ts",
  "src/lib/agent/tools/run-chapter-workflow.ts",
  "src/lib/analytics.ts",
  "src/lib/antigravity-acp-client.ts",
  "src/lib/antigravity-cli-transport.ts",
  "src/lib/codex-cli-transport.ts",
  "src/lib/dedup-runner.ts",
  "src/lib/novel/book-analysis/library-state.ts",
  "src/lib/novel/character/character-aura-document.ts",
  "src/lib/novel/character/character-aura.ts",
  "src/lib/novel/character/character-workstation-store.ts",
  "src/lib/novel/memory/community-summary-recovery.ts",
  "src/lib/novel/context/context-engine-outline.ts",
  "src/lib/novel/context/context-engine-technique-sources.ts",
  "src/lib/novel/skills/craft-preset-applier.ts",
  "src/lib/novel/export-kit/data-manager.ts",
  "src/lib/novel/de-ai/de-ai-adapter.ts",
  "src/lib/novel/de-ai-batch/scheduler.ts",
  "src/lib/novel/de-ai/de-ai-skill-library.ts",
  "src/lib/novel/chapter/deep-chapter-review.ts",
  "src/lib/novel/planning/director-auto-advance.ts",
  "src/lib/novel/planning/director-orchestrator.ts",
  "src/lib/novel/export-kit/format-normalizer.ts",
  "src/lib/novel/jsonl-rotation.ts",
  "src/lib/novel/canon/kb-shadow-collector.ts",
  "src/lib/novel/control-plane/main-control-closure-tools.ts",
  "src/lib/novel/control-plane/main-control-mcp-tools.ts",
  "src/lib/novel/control-plane/main-control-draft-actions.ts",
  "src/lib/novel/memory/source-taint-tracker.ts",
  "src/lib/novel/pipeline/stage-output-journal.ts",
  "src/lib/novel/review/start-six-dimension-review-run.ts",
  "src/lib/novel/skills/user-skill-store.ts",
  "src/lib/novel/context/vector-search-core.ts",
  "src/lib/novel/context/wiki-fts-native.ts",
  "src/lib/persist.ts",
  "src/lib/search.ts",
  "src/lib/source-lifecycle.ts",
  "src/lib/wiki-graph.ts",
  "src/components/backup/CloudBackupPanel.tsx",
  "src/components/chat/chat-message.tsx",
  "src/components/chat/chat-panel-continue-unfinished.ts",
  "src/components/dashboard/dashboard-view.tsx",
  "src/components/graph/sigma-graph-views.tsx",
  "src/components/graph/use-graph-layout-worker.ts",
  "src/components/layout/nav-items.ts",
  "src/components/layout/use-preview-chapter-lifecycle.ts",
  "src/components/novel/antigravity-acp-view.tsx",
  "src/components/novel/book-analysis-version-history.tsx",
  "src/components/novel/export-center-view.tsx",
  "src/components/novel/foreshadowing-panel.tsx",
  "src/components/novel/hooks/use-library-operations.ts",
  "src/components/review/review-view-helpers.ts",
  "src/components/review/use-review-rewrite.ts",
  "src/components/settings/mcp-remote-credential-control.tsx",
  "src/components/settings/sections/custom-provider-cards.tsx",
  "src/components/settings/sections/maintenance-section.tsx",
  "src/components/settings/sections/use-external-control.ts",
  "src/components/settings/sync-settings.tsx",
  "src/components/skill-library/skill-library-view.tsx",
  "src/components/skill-library/unified-skill-library-view.tsx",
  "src/components/skill-library/writing-skill-sidebar-panel.tsx",
  "src/components/skill-library/writing-skill-library-view.tsx",
  "src/components/skills/SkillPackPanel.tsx",
  "src/components/sources/outline-chat-panel.tsx",
  "src/components/sources/outline-generator-dialog.tsx",
  "src/lib/mcp/draft-record-review-helpers.ts",
  "src/lib/novel/canon/canon-backfill.ts",
  "src/lib/novel/canon/canon-backfill-ops.ts",
  "src/lib/novel/chapter/deep-chapter-generation.ts",
  "src/lib/novel/planning/aggregate.ts",
  "src/lib/project-identity.ts",
  "src/lib/agent/runner.ts",
  "src/lib/agent/tools/read-markdown-resource.ts",
  "src/lib/ingest.ts",
  "src/lib/lint.ts",
  "src/lib/llm-providers-google.ts",
  "src/lib/novel/character/bindable-characters.ts",
  "src/lib/novel/book-analysis/llm-json.ts",
  "src/lib/novel/book-analysis/result-loader.ts",
  "src/lib/novel/skills/skill-favorite.ts",
  "src/components/layout/sidebar-panel.tsx",
  "src/components/chat/chat-message-markers.ts",
  "src/components/graph/use-graph-view-controller.ts",
  "src/components/layout/activity-panel.tsx",
  "src/components/layout/book-analysis-sidebar-panel.tsx",
  "src/components/layout/review-center-sidebar-panel.tsx",
  "src/components/layout/sidebar-helpers.ts",
])

const OBSERVABLE_CALL_RE =
  /^(?:logger\.(?:error|warn)|console\.(?:error|warn)|toast\.(?:error|warning)|(?:[A-Za-z_$][\w$]*\.)*(?:recordGap|addGap|pushWarning|reportError|logError|onError|reject)|(?:[A-Za-z_$][\w$]*\.)*(?:warnings|errors|gaps|failures|diagnostics)\.push)$/

export function isSilentCatchTargetFile(relPath) {
  const norm = relPath.split("\\").join("/")
  if (!norm.startsWith("src/")) return false
  if (norm.startsWith("src/test-helpers/")) return false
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
 * 收集 BindingName（标识符 / 对象解构 / 数组解构）中声明的全部局部变量名。
 */
function collectBindingNames(nameNode, out = new Set()) {
  if (!nameNode) return out
  if (ts.isIdentifier(nameNode)) {
    out.add(nameNode.text)
    return out
  }
  if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out)
    }
  }
  return out
}

function isDiscardedIdentifierRef(idNode) {
  let cur = idNode
  while (cur.parent && ts.isParenthesizedExpression(cur.parent)) cur = cur.parent
  const parent = cur.parent
  if (!parent) return false
  if (ts.isVoidExpression(parent) && parent.expression === cur) return true
  if (ts.isExpressionStatement(parent) && parent.expression === cur) return true
  return false
}

function isNonValueIdentifierPosition(idNode) {
  const parent = idNode.parent
  if (!parent) return false
  if (ts.isPropertyAccessExpression(parent) && parent.name === idNode) return true
  if (ts.isPropertyAssignment(parent) && parent.name === idNode) return true
  if (ts.isMethodDeclaration(parent) && parent.name === idNode) return true
  if (ts.isPropertyDeclaration(parent) && parent.name === idNode) return true
  if (ts.isGetAccessorDeclaration(parent) && parent.name === idNode) return true
  if (ts.isSetAccessorDeclaration(parent) && parent.name === idNode) return true
  if (ts.isBindingElement(parent) && (parent.name === idNode || parent.propertyName === idNode)) return true
  if (ts.isVariableDeclaration(parent) && parent.name === idNode) return true
  if (ts.isParameter(parent) && parent.name === idNode) return true
  if (ts.isFunctionDeclaration(parent) && parent.name === idNode) return true
  if (ts.isFunctionExpression(parent) && parent.name === idNode) return true
  if (ts.isClassDeclaration(parent) && parent.name === idNode) return true
  if (ts.isClassExpression(parent) && parent.name === idNode) return true
  if (ts.isLabeledStatement(parent) && parent.label === idNode) return true
  if (ts.isBreakOrContinueStatement(parent) && parent.label === idNode) return true
  return false
}

/**
 * 判断 `catch (binding) { ... }` 中绑定的异常变量是否在块内被实际消费
 * （排除未引用、仅 `void err` 丢弃、裸 `err;` 语句、属性名与嵌套遮蔽声明）。
 */
export function isCatchBindingActivelyUsed(catchClause) {
  if (!catchClause.variableDeclaration) return false
  const names = collectBindingNames(catchClause.variableDeclaration.name)
  if (names.size === 0) return false

  let used = false
  const visit = (node, activeNames) => {
    if (used || activeNames.size === 0) return
    if (ts.isTypeNode(node)) return

    let nextNames = activeNames
    if (node !== catchClause && ts.isCatchClause(node) && node.variableDeclaration) {
      const shadowed = collectBindingNames(node.variableDeclaration.name)
      if ([...shadowed].some((n) => activeNames.has(n))) {
        nextNames = new Set([...activeNames].filter((n) => !shadowed.has(n)))
      }
    } else if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node)
    ) {
      const shadowed = new Set()
      for (const param of node.parameters) collectBindingNames(param.name, shadowed)
      if ([...shadowed].some((n) => activeNames.has(n))) {
        nextNames = new Set([...activeNames].filter((n) => !shadowed.has(n)))
      }
    }

    if (
      ts.isIdentifier(node) &&
      nextNames.has(node.text) &&
      !isNonValueIdentifierPosition(node) &&
      !isDiscardedIdentifierRef(node)
    ) {
      used = true
      return
    }
    ts.forEachChild(node, (child) => visit(child, nextNames))
  }

  visit(catchClause.block, names)
  return used
}

/**
 * 审计单个源码文件中带绑定变量的 `catch (err) { ... }` 未观测捕获：
 *   - `unusedBoundCatch`：无显式观测且绑定变量未被实际消费（绕过 `bareTryCatchFallback` 风险，零容忍锚点严格拦截）。
 *   - `unobservedBoundCatch`：无显式观测但绑定变量已被引用（如 `return { error }` 或自定义降级函数，供渐进审计）。
 */
export function inspectBoundSilentCatches(relPath, content) {
  const scriptKind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind)

  let unusedBoundCatch = 0
  let unobservedBoundCatch = 0
  const hits = []

  const visit = (node) => {
    if (
      ts.isCatchClause(node) &&
      node.block.statements.length > 0 &&
      node.variableDeclaration &&
      !hasErrorObservability(node.block, sf)
    ) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
      const binding = node.variableDeclaration.name.getText(sf)
      if (isCatchBindingActivelyUsed(node)) {
        unobservedBoundCatch += 1
        hits.push({ kind: "unobservedBoundCatch", line: line + 1, binding })
      } else {
        unusedBoundCatch += 1
        hits.push({ kind: "unusedBoundCatch", line: line + 1, binding })
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  hits.sort((a, b) => a.line - b.line || a.kind.localeCompare(b.kind))

  return {
    unusedBoundCatch,
    unobservedBoundCatch,
    total: unusedBoundCatch + unobservedBoundCatch,
    hits,
  }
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
  const rawUnusedBoundFiles = {}
  const rawUnobservedBoundFiles = {}
  const categories = {
    silentPromiseCatch: 0,
    emptyTryCatch: 0,
    bareTryCatchFallback: 0,
  }
  let total = 0
  let unobservedBoundTotal = 0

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
    const boundInspected = inspectBoundSilentCatches(relPath, content)
    if (boundInspected.unusedBoundCatch > 0) {
      rawUnusedBoundFiles[relPath] = boundInspected.unusedBoundCatch
    }
    if (boundInspected.unobservedBoundCatch > 0) {
      rawUnobservedBoundFiles[relPath] = boundInspected.unobservedBoundCatch
      unobservedBoundTotal += boundInspected.unobservedBoundCatch
    }
  }

  return {
    scannedFiles: paths.length,
    total,
    unobservedBoundTotal,
    categories,
    files: sortObjectKeys(rawFiles),
    unusedBoundFiles: sortObjectKeys(rawUnusedBoundFiles),
    unobservedBoundFiles: sortObjectKeys(rawUnobservedBoundFiles),
  }
}

/**
 * 纯校验函数：对 `unobservedBoundCatch` 执行严格 shrink-only fail-closed 门禁（#203.14 方案 A）：
 *   1. 文件不在 baseline 中但存在 `unobservedBoundCatch` 违规 → FAIL；
 *   2. 文件实际违规计数 > baseline 计数 → FAIL；
 *   3. 文件实际违规计数 < baseline 计数，或 baseline 中记录的文件已不存在 / 实际计数已清零 → FAIL，
 *      并提示运行 `node scripts/check-silent-catch.mjs --shrink-baseline`。
 */
export function validateUnobservedBoundCatchRatchet(
  actualUnobservedFiles,
  boundBaseline,
  rootDir = null,
) {
  const details = []
  const regressions = []
  const actual =
    actualUnobservedFiles && typeof actualUnobservedFiles === "object" ? actualUnobservedFiles : {}
  const base = boundBaseline && typeof boundBaseline === "object" && !Array.isArray(boundBaseline)
    ? boundBaseline
    : null

  if (!base) {
    const msg = `未观测绑定 catch 基线格式无效（须为 { "<repo相对路径>": <违规计数> } 对象）`
    return { ok: false, details: [msg], regressions: [msg], totalActual: 0, totalBaseline: 0 }
  }

  let totalActual = 0
  let totalBaseline = 0

  for (const [file, count] of Object.entries(actual).sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof count !== "number" || count <= 0) continue
    totalActual += count
    const baseCount = base[file]
    if (typeof baseCount !== "number") {
      const msg = `新增未观测绑定 catch 违规文件: ${file} = ${count} 处（未登记于 ${BOUND_BASELINE_REL_PATH}）`
      details.push(msg)
      regressions.push(msg)
    } else if (count > baseCount) {
      const msg = `未观测绑定 catch 违规计数上升: ${file} = ${count} 处 > 基线 ${baseCount} 处（只减不增）`
      details.push(msg)
      regressions.push(msg)
    }
  }

  for (const [file, baseCount] of Object.entries(base).sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof baseCount !== "number" || !Number.isInteger(baseCount) || baseCount <= 0) {
      details.push(
        `未观测绑定 catch 基线条目无效: ${file} = ${String(baseCount)}（请运行 node scripts/check-silent-catch.mjs --shrink-baseline）`,
      )
      continue
    }
    totalBaseline += baseCount
    const actualCount = typeof actual[file] === "number" ? actual[file] : 0
    if (rootDir && !existsSync(join(rootDir, file))) {
      details.push(
        `未观测绑定 catch 基线存在陈旧条目（文件已不存在）: ${file}（基线 ${baseCount} 处，请运行 node scripts/check-silent-catch.mjs --shrink-baseline）`,
      )
    } else if (actualCount < baseCount) {
      details.push(
        `未观测绑定 catch 基线存在陈旧条目: ${file} = ${actualCount} 处 < 基线 ${baseCount} 处（请运行 node scripts/check-silent-catch.mjs --shrink-baseline）`,
      )
    }
  }

  return {
    ok: details.length === 0,
    details,
    regressions,
    totalActual,
    totalBaseline,
  }
}

export function buildShrunkBoundBaseline(actualUnobservedFiles, boundBaseline) {
  const shrunk = {}
  for (const [file, baseCount] of Object.entries(boundBaseline).sort(([a], [b]) => a.localeCompare(b))) {
    const actualCount = typeof actualUnobservedFiles?.[file] === "number" ? actualUnobservedFiles[file] : 0
    if (actualCount > 0 && actualCount <= baseCount) {
      shrunk[file] = actualCount
    }
  }
  return sortObjectKeys(shrunk)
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
  const actualUnusedBoundFiles =
    actual?.unusedBoundFiles && typeof actual.unusedBoundFiles === "object"
      ? actual.unusedBoundFiles
      : {}
  const baseFiles = baseline?.files && typeof baseline.files === "object" ? baseline.files : {}
  const actualTotal = typeof actual?.total === "number" ? actual.total : 0
  const baseTotal = typeof baseline?.total === "number" ? baseline.total : 0

  for (const anchor of [...anchorFiles].sort()) {
    const anchorCount = actualFiles[anchor] ?? 0
    if (anchorCount > 0) {
      details.push(`零容忍锚点文件存在静默捕获: ${anchor} = ${anchorCount} 处（必须保持 0）`)
    }
  }
  for (const [file, unusedBoundCount] of Object.entries(actualUnusedBoundFiles).sort(([a], [b]) => a.localeCompare(b))) {
    if (unusedBoundCount > 0) {
      const prefix = anchorFiles.has(file) ? "零容忍锚点文件" : "生产文件"
      details.push(
        `${prefix}存在未使用绑定变量的静默 catch: ${file} = ${unusedBoundCount} 处（禁止用未使用 err 绕过门禁）`,
      )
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
 * 执行仓库级静默捕获 AST 棘轮检查（含 `unobservedBoundCatch` 严格 shrink-only 基线门禁）。
 */
export function runSilentCatchCheck(
  rootDir = ROOT,
  baselinePath = join(rootDir, BASELINE_REL_PATH),
  anchorFiles = SILENT_CATCH_ZERO_ANCHOR_FILES,
  boundBaselinePath = join(rootDir, BOUND_BASELINE_REL_PATH),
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
        unusedBoundFiles: 0,
        unobservedBoundTotal: 0,
        unobservedBoundBaselineTotal: 0,
        unobservedBoundFiles: 0,
        categories: { silentPromiseCatch: 0, emptyTryCatch: 0, bareTryCatchFallback: 0 },
      },
    }
  }

  if (!existsSync(boundBaselinePath)) {
    const missingMsg = `缺少未观测绑定 catch 棘轮基线文件: ${toPosixRel(rootDir, boundBaselinePath)}`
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
        unusedBoundFiles: 0,
        unobservedBoundTotal: 0,
        unobservedBoundBaselineTotal: 0,
        unobservedBoundFiles: 0,
        categories: { silentPromiseCatch: 0, emptyTryCatch: 0, bareTryCatchFallback: 0 },
      },
    }
  }

  const missingAnchorDetails = findMissingAnchorDetails(rootDir, anchorFiles)

  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"))
  const boundBaseline = JSON.parse(readFileSync(boundBaselinePath, "utf8"))
  const actual = measureSilentCatches(rootDir)
  const validation = validateSilentCatchRatchet(actual, baseline, anchorFiles)
  const boundValidation = validateUnobservedBoundCatchRatchet(
    actual.unobservedBoundFiles,
    boundBaseline,
    rootDir,
  )
  const details = [...validation.details, ...boundValidation.details, ...missingAnchorDetails]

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
      unusedBoundFiles: Object.keys(actual.unusedBoundFiles).length,
      unobservedBoundTotal: boundValidation.totalActual,
      unobservedBoundBaselineTotal: boundValidation.totalBaseline,
      unobservedBoundFiles: Object.keys(actual.unobservedBoundFiles).length,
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
  const boundBaselinePath = join(rootDir, BOUND_BASELINE_REL_PATH)

  if (argv.includes("--shrink-baseline")) {
    if (!existsSync(boundBaselinePath)) {
      console.error(
        `[silent-catch-ratchet] FAIL: 缺少未观测绑定 catch 基线文件 ${toPosixRel(rootDir, boundBaselinePath)}，拒绝执行 --shrink-baseline`,
      )
      return 1
    }
    const existingBound = JSON.parse(readFileSync(boundBaselinePath, "utf8"))
    const actual = measureSilentCatches(rootDir)
    const boundCheck = validateUnobservedBoundCatchRatchet(actual.unobservedBoundFiles, existingBound, rootDir)
    if (boundCheck.regressions.length > 0) {
      for (const line of boundCheck.regressions) console.error(`[silent-catch-ratchet] FAIL: ${line}`)
      console.error(
        "[silent-catch-ratchet] 拒绝 --shrink-baseline：检测到未观测绑定 catch 新增违规或计数上升（不改写基线）。",
      )
      return 1
    }
    const shrunk = buildShrunkBoundBaseline(actual.unobservedBoundFiles, existingBound)
    writeFileSync(boundBaselinePath, `${JSON.stringify(shrunk, null, 2)}\n`, "utf8")
    const shrunkTotal = Object.values(shrunk).reduce((acc, n) => acc + n, 0)
    console.log(
      `[silent-catch-ratchet] bound baseline shrunk: total=${shrunkTotal} across ${Object.keys(shrunk).length} files`,
    )
    return 0
  }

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
        const unusedBound = actual.unusedBoundFiles?.[anchor] ?? 0
        if (count > 0 || unusedBound > 0) {
          const parts = []
          if (count > 0) parts.push(`${count} 处静默捕获`)
          if (unusedBound > 0) parts.push(`${unusedBound} 处未使用绑定 catch`)
          anchorViolations.push(`${anchor} (${parts.join(", ")})`)
        }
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
  const report = runSilentCatchCheck(rootDir, baselinePath, anchorFiles, boundBaselinePath)
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else if (report.ok) {
    console.log(
      `[silent-catch-ratchet] PASS: total=${report.summary.total}/${report.summary.baselineTotal} across ${report.summary.files} files (${report.summary.anchorCount} zero anchors), unobservedBound=${report.summary.unobservedBoundTotal}/${report.summary.unobservedBoundBaselineTotal} across ${report.summary.unobservedBoundFiles} files`,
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
