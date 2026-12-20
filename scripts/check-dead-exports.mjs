#!/usr/bin/env node
/**
 * check-dead-exports.mjs — TypeScript 生产导出死代码静态扫描与只减不增棘轮门禁 (D5.4)
 *
 * 使用 TypeScript AST 扫描 `src/**`：
 *   1. 提取全部非测试、非生成、非入口/纯类型声明文件的命名值导出（function / const / let / class / enum）。
 *   2. 在全仓（含 `src/` 生产代码、测试、`e2e/` 与 `scripts/`）统计静态 `import`、动态 `import()`、
 *      `export { ... } from`、`export * from` 与命名空间属性访问引用。
 *   3. 将未被引用的导出项与 `scripts/dead-exports-baseline.json` 对比：禁止新增任何死导出，
 *      数量下降时允许 `--write-baseline` 单调收紧。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
export const BASELINE_REL_PATH = "scripts/dead-exports-baseline.json"
const EXCLUDED_DIRS = new Set(["node_modules", ".git", "target", "dist", "coverage", "archive"])

const toPosix = (p) => p.split("\\").join("/")

function walkTsFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir).sort()) {
    if (EXCLUDED_DIRS.has(entry)) continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      walkTsFiles(full, out)
    } else if (/\.(ts|tsx|mjs|mts)$/.test(entry) && !/\.d\.[cm]?ts$/.test(entry)) {
      out.push(full)
    }
  }
  return out
}

function isDomainBarrelFile(rel) {
  return /^src\/lib\/novel\/[^/]+\/index\.ts$/.test(rel)
}

function isExportTargetFile(rel) {
  if (!rel.startsWith("src/")) return false
  if (/\.(spec|test|bench)\.[cm]?[jt]sx?$/.test(rel)) return false
  if (rel.startsWith("src/test-helpers/")) return false
  if (/\.generated\.ts$/.test(rel)) return false
  if (rel === "src/main.tsx" || rel === "src/App.tsx") return false
  if (rel.startsWith("src/types/") || rel.startsWith("src/i18n/")) return false
  // 领域公开子 barrel 本身由传递消费图追踪，不重复计为实现源导出
  if (isDomainBarrelFile(rel)) return false
  return true
}

function resolveImportTarget(fromAbs, spec, rootDir, fileSet) {
  if (!spec || (!spec.startsWith(".") && !spec.startsWith("@/"))) return null
  const base = spec.startsWith("@/")
    ? join(rootDir, "src", spec.slice(2))
    : resolve(dirname(fromAbs), spec)
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.mjs`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ]
  for (const c of candidates) {
    const rel = toPosix(relative(rootDir, c))
    if (fileSet.has(rel)) return rel
  }
  return null
}

function hasExportModifier(node) {
  return Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
}

function hasDefaultModifier(node) {
  return Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword))
}

function isTypeOnlyExport(node) {
  return ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)
}

function extractValueExports(sourceFile) {
  const names = new Set()
  for (const stmt of sourceFile.statements) {
    if (ts.isExportAssignment(stmt)) {
      if (!stmt.isExportEquals) names.add("default")
      continue
    }
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly || !stmt.exportClause || !ts.isNamedExports(stmt.exportClause)) continue
      for (const el of stmt.exportClause.elements) {
        if (!el.isTypeOnly) names.add(el.name.text)
      }
      continue
    }
    if (!hasExportModifier(stmt) || isTypeOnlyExport(stmt)) continue
    if (hasDefaultModifier(stmt)) {
      names.add("default")
      continue
    }
    if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
      if (stmt.name) names.add(stmt.name.text)
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) names.add(decl.name.text)
      }
    }
  }
  return [...names].sort()
}

function isTestOnlyFile(rel) {
  return /\.(spec|test|bench)\.[cm]?[jt]sx?$/.test(rel) || rel.startsWith("src/test-helpers/") || rel.startsWith("e2e/")
}

export function measureDeadExports(rootDir = ROOT) {
  const allAbs = [
    ...walkTsFiles(join(rootDir, "src")),
    ...walkTsFiles(join(rootDir, "e2e")),
    ...walkTsFiles(join(rootDir, "scripts")),
  ]
  const fileSet = new Set(allAbs.map((a) => toPosix(relative(rootDir, a))))

  const exportsByFile = new Map()
  const referencedByFile = new Map() // targetRel -> Set<string> ("*" means namespace/star import)
  const prodReferencedByFile = new Map() // targetRel -> Set<string> (non-test consumers only)
  // 领域 barrel 传递再导出图：仅当非 barrel 消费方真正引用 barrel 导出名时，才向底层实现文件传播引用
  const barrelNamedReexports = new Map() // barrelRel -> Map<exportedName, Array<{ targetRel, targetName }>>
  const barrelStarReexports = new Map() // barrelRel -> Set<targetRel>

  const markRefMap = (map, targetRel, name) => {
    let set = map.get(targetRel)
    if (!set) {
      set = new Set()
      map.set(targetRel, set)
    }
    set.add(name)
  }

  for (const abs of allAbs) {
    const rel = toPosix(relative(rootDir, abs))
    const isTestConsumer = isTestOnlyFile(rel)
    const markRef = (targetRel, name) => {
      markRefMap(referencedByFile, targetRel, name)
      if (!isTestConsumer) markRefMap(prodReferencedByFile, targetRel, name)
    }
    const text = readFileSync(abs, "utf8")
    const kind = rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind)

    if (isExportTargetFile(rel)) {
      const exps = extractValueExports(sf)
      if (exps.length > 0) exportsByFile.set(rel, exps)
    }

    const namespaceBindings = new Map() // localId -> Set<targetRel>
    const dynamicHandled = new WeakSet()

    const visit = (node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const target = resolveImportTarget(abs, node.moduleSpecifier.text, rootDir, fileSet)
        if (target && node.importClause && !node.importClause.isTypeOnly) {
          if (node.importClause.name) markRef(target, "default")
          const nb = node.importClause.namedBindings
          if (nb) {
            if (ts.isNamespaceImport(nb)) {
              const id = nb.name.text
              let set = namespaceBindings.get(id)
              if (!set) {
                set = new Set()
                namespaceBindings.set(id, set)
              }
              set.add(target)
            } else if (ts.isNamedImports(nb)) {
              for (const el of nb.elements) {
                if (el.isTypeOnly) continue
                markRef(target, (el.propertyName ?? el.name).text)
              }
            }
          }
        }
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const target = resolveImportTarget(abs, node.moduleSpecifier.text, rootDir, fileSet)
        if (target && !node.isTypeOnly) {
          if (!node.exportClause) {
            let stars = barrelStarReexports.get(rel)
            if (!stars) {
              stars = new Set()
              barrelStarReexports.set(rel, stars)
            }
            stars.add(target)
          } else if (ts.isNamedExports(node.exportClause)) {
            let named = barrelNamedReexports.get(rel)
            if (!named) {
              named = new Map()
              barrelNamedReexports.set(rel, named)
            }
            for (const el of node.exportClause.elements) {
              if (el.isTypeOnly) continue
              const exportedName = el.name.text
              const targetName = (el.propertyName ?? el.name).text
              const list = named.get(exportedName) ?? []
              list.push({ targetRel: target, targetName })
              named.set(exportedName, list)
            }
          }
        }
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isObjectBindingPattern(node.name) &&
        node.initializer &&
        ts.isAwaitExpression(node.initializer) &&
        ts.isCallExpression(node.initializer.expression) &&
        node.initializer.expression.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.initializer.expression.arguments.length === 1 &&
        ts.isStringLiteral(node.initializer.expression.arguments[0])
      ) {
        const call = node.initializer.expression
        const target = resolveImportTarget(abs, call.arguments[0].text, rootDir, fileSet)
        if (target) {
          let hasRest = false
          for (const el of node.name.elements) {
            if (el.dotDotDotToken) {
              hasRest = true
              break
            }
            const prop = el.propertyName
              ? ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)
                ? el.propertyName.text
                : null
              : ts.isIdentifier(el.name)
                ? el.name.text
                : null
            if (prop) markRef(target, prop)
            else hasRest = true
          }
          if (hasRest) markRef(target, "*")
          dynamicHandled.add(call)
        }
      } else if (
        ts.isCallExpression(node) &&
        !dynamicHandled.has(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        const target = resolveImportTarget(abs, node.arguments[0].text, rootDir, fileSet)
        if (target) markRef(target, "*")
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)

    // 精确追踪 `import * as ns` 的属性访问；仅在 ns 逃逸为不透明值（如传参/动态下标）时回退 `"*"`
    if (namespaceBindings.size > 0) {
      const scanNs = (node) => {
        if (ts.isImportDeclaration(node)) return
        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
          const targets = namespaceBindings.get(node.expression.text)
          if (targets) {
            for (const t of targets) markRef(t, node.name.text)
            return
          }
        }
        if (ts.isIdentifier(node)) {
          const targets = namespaceBindings.get(node.text)
          if (targets) {
            const p = node.parent
            const isTypePos = p && (ts.isTypeReferenceNode(p) || ts.isQualifiedName(p) || ts.isTypeQueryNode(p))
            const isPropKey = p && (ts.isPropertyAssignment(p) && p.name === node)
            if (!isTypePos && !isPropKey) {
              for (const t of targets) markRef(t, "*")
            }
          }
        }
        ts.forEachChild(node, scanNs)
      }
      scanNs(sf)
    }
  }

  // 沿所有再导出文件（含领域 barrel 与通用 re-export 模块）传递传播消费引用（不动点迭代）
  const propagateBarrelRefs = (refMap) => {
    let changed = true
    while (changed) {
      changed = false
      for (const [barrelRel, names] of [...refMap.entries()]) {
        const namedMap = barrelNamedReexports.get(barrelRel)
        const starSet = barrelStarReexports.get(barrelRel)
        if (!namedMap && !starSet) continue
        if (names.has("*")) {
          if (namedMap) {
            for (const targets of namedMap.values()) {
              for (const { targetRel, targetName } of targets) {
                const prevSize = refMap.get(targetRel)?.size ?? 0
                markRefMap(refMap, targetRel, targetName)
                if ((refMap.get(targetRel)?.size ?? 0) > prevSize) changed = true
              }
            }
          }
          if (starSet) {
            for (const targetRel of starSet) {
              const prevSize = refMap.get(targetRel)?.size ?? 0
              markRefMap(refMap, targetRel, "*")
              if ((refMap.get(targetRel)?.size ?? 0) > prevSize) changed = true
            }
          }
          continue
        }
        for (const sym of names) {
          const directTargets = namedMap?.get(sym)
          if (directTargets) {
            for (const { targetRel, targetName } of directTargets) {
              const prevSize = refMap.get(targetRel)?.size ?? 0
              markRefMap(refMap, targetRel, targetName)
              if ((refMap.get(targetRel)?.size ?? 0) > prevSize) changed = true
            }
          }
          if (starSet) {
            for (const targetRel of starSet) {
              const prevSize = refMap.get(targetRel)?.size ?? 0
              markRefMap(refMap, targetRel, sym)
              if ((refMap.get(targetRel)?.size ?? 0) > prevSize) changed = true
            }
          }
        }
      }
    }
  }
  propagateBarrelRefs(referencedByFile)
  propagateBarrelRefs(prodReferencedByFile)

  const deadByFile = {}
  const testOnlyByFile = {}
  let total = 0
  let testOnlyTotal = 0
  for (const [rel, exps] of [...exportsByFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const refs = referencedByFile.get(rel)
    const prodRefs = prodReferencedByFile.get(rel)
    if (!refs?.has("*")) {
      const dead = exps.filter((name) => !refs?.has(name))
      if (dead.length > 0) {
        deadByFile[rel] = dead
        total += dead.length
      }
    }
    if (!prodRefs?.has("*")) {
      const testOnly = exps.filter((name) => (refs?.has("*") || refs?.has(name)) && !prodRefs?.has(name))
      if (testOnly.length > 0) {
        testOnlyByFile[rel] = testOnly
        testOnlyTotal += testOnly.length
      }
    }
  }
  return { total, files: deadByFile, testOnlyTotal, testOnlyFiles: testOnlyByFile, scannedFiles: exportsByFile.size }
}

export function validateDeadExportsRatchet(actual, baseline) {
  const details = []
  const decreased = []
  const actualFiles = actual?.files ?? {}
  const baseFiles = baseline?.files ?? {}
  const baseTotal = typeof baseline?.total === "number" ? baseline.total : 0

  const allFiles = new Set([...Object.keys(actualFiles), ...Object.keys(baseFiles)])
  for (const file of [...allFiles].sort()) {
    const cur = actualFiles[file] ?? []
    const base = Array.isArray(baseFiles[file]) ? baseFiles[file] : []
    const baseSet = new Set(base)
    const added = cur.filter((sym) => !baseSet.has(sym))
    if (added.length > 0) {
      details.push(`新增未引用导出: ${file} -> ${added.join(", ")}`)
    } else if (cur.length < base.length) {
      decreased.push(`未引用导出减少: ${file} (${base.length} -> ${cur.length})`)
    }
  }
  if (actual.total > baseTotal) {
    details.push(`死导出总数回涨: ${actual.total} > 基线 ${baseTotal}`)
  }
  if (baseline?.testOnlyFiles && typeof baseline.testOnlyFiles === "object") {
    const actualTestOnly = actual?.testOnlyFiles ?? {}
    const baseTestOnly = baseline.testOnlyFiles
    const allTestOnlyFiles = new Set([...Object.keys(actualTestOnly), ...Object.keys(baseTestOnly)])
    for (const file of [...allTestOnlyFiles].sort()) {
      const cur = actualTestOnly[file] ?? []
      const base = Array.isArray(baseTestOnly[file]) ? baseTestOnly[file] : []
      const baseSet = new Set(base)
      const added = cur.filter((sym) => !baseSet.has(sym))
      if (added.length > 0) {
        details.push(`新增仅测试引用导出: ${file} -> ${added.join(", ")}`)
      } else if (cur.length < base.length) {
        decreased.push(`仅测试引用导出减少: ${file} (${base.length} -> ${cur.length})`)
      }
    }
  }
  if (typeof baseline?.testOnlyTotal === "number" && typeof actual?.testOnlyTotal === "number") {
    if (actual.testOnlyTotal > baseline.testOnlyTotal) {
      details.push(`仅测试引用导出总数回涨: ${actual.testOnlyTotal} > 基线 ${baseline.testOnlyTotal}`)
    } else if (actual.testOnlyTotal < baseline.testOnlyTotal) {
      decreased.push(`仅测试引用导出减少: ${baseline.testOnlyTotal} -> ${actual.testOnlyTotal}`)
    }
  }
  return { ok: details.length === 0, details, decreased }
}

export function main(argv = process.argv.slice(2), rootDir = ROOT) {
  const baselinePath = join(rootDir, BASELINE_REL_PATH)
  const actual = measureDeadExports(rootDir)

  if (argv.includes("--write-baseline")) {
    if (existsSync(baselinePath) && !argv.includes("--force-init")) {
      const existing = JSON.parse(readFileSync(baselinePath, "utf8"))
      const v = validateDeadExportsRatchet(actual, existing)
      if (!v.ok) {
        for (const d of v.details) console.error(`[dead-exports] FAIL: ${d}`)
        return 1
      }
    }
    const payload = {
      version: 4,
      total: actual.total,
      testOnlyTotal: actual.testOnlyTotal,
      files: actual.files,
      testOnlyFiles: actual.testOnlyFiles,
    }
    mkdirSync(dirname(baselinePath), { recursive: true })
    writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
    console.log(
      `[dead-exports] baseline written: total=${payload.total}, testOnly=${payload.testOnlyTotal}, files=${Object.keys(payload.files).length} (scanned=${actual.scannedFiles})`,
    )
    return 0
  }

  if (!existsSync(baselinePath)) {
    console.error(`[dead-exports] FAIL: missing baseline ${BASELINE_REL_PATH}`)
    return 1
  }
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"))
  const v = validateDeadExportsRatchet(actual, baseline)
  if (argv.includes("--json")) {
    process.stdout.write(
      `${JSON.stringify({ ok: v.ok, actual: actual.total, baseline: baseline.total, testOnlyActual: actual.testOnlyTotal, testOnlyBaseline: baseline.testOnlyTotal ?? null, ...v }, null, 2)}\n`,
    )
  } else if (v.ok) {
    const testOnlyCap = typeof baseline.testOnlyTotal === "number" ? `/${baseline.testOnlyTotal}` : ""
    console.log(
      `[dead-exports] PASS: ${actual.total}/${baseline.total} unreferenced exports across ${Object.keys(actual.files).length} files (testOnly=${actual.testOnlyTotal}${testOnlyCap}, scanned=${actual.scannedFiles})`,
    )
    if (v.decreased.length > 0) {
      console.log(`[dead-exports] INFO: ${v.decreased.length} items improved; run --write-baseline to tighten`)
    }
  } else {
    for (const d of v.details) console.error(`[dead-exports] FAIL: ${d}`)
  }
  return v.ok ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}
