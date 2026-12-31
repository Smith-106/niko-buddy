#!/usr/bin/env node
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * check-ipc-wire-parity.mjs — Rust ↔ TypeScript IPC 线协议字段对账守卫（Issue #210-4 升级版）
 *
 * 永久防线，杜绝「Rust 侧 #[serde(flatten)] / 字段重命名与前端 TS 契约漂移、Mock 单测自证假绿、
 * 生产代码绕过 invokeTyped 裸调 invoke()」：
 *   1. 使用 TypeScript Compiler API 完整解析全部 `export interface` 与 `export type` 声明
 *      （覆盖嵌套内联对象属性、extends 继承链、`A & B` 交叉类型、`Partial<Base> & { ... }` 可选展平）；
 *   2. 全仓扫描 `src-tauri/src` 全部 `#[serde(flatten)]` 结构体，凡出现在
 *      `src/lib/tauri-ipc-contracts.generated.ts` 的 DTO（interface 或 type），必须已展平为
 *      `extends` / `&`，严禁把被展平的字段名生成为嵌套属性；
 *   3. 扫描 `src/commands/*.ts`（命令封装层）所有与 generated 同名的 exported interface / type，
 *      展开继承与交叉链后比对有效字段集，要求 100% 零漂移；
 *   4. 扫描 `src/` 全部生产源码（排除测试/基准/类型声明及 `invokeTyped` 唯一封装层），
 *      严禁新增绕过 `invokeTyped` 的裸 `@tauri-apps/api/core` `invoke()` 导入或调用。
 */

import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import ts from "typescript"

const DEFAULT_ROOT = path.resolve(import.meta.dirname, "..")

/** 唯一允许直接封装 `@tauri-apps/api/core` `invoke` 的受控前端模块白名单。 */
export const RAW_INVOKE_ALLOWLIST = new Set([
  "src/lib/tauri-ipc-contracts.generated.ts",
  "src/lib/tauri-invoke.ts",
])

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "target" || entry.name === "node_modules" || entry.name === "__tests__") continue
      walkFiles(full, predicate, out)
    } else if (predicate(full, entry.name)) {
      out.push(full)
    }
  }
  return out
}

function hasExportModifier(node) {
  return Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
}

function getPropertyNameText(nameNode) {
  if (!nameNode) return null
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text
  }
  return null
}

function extractMembersToMap(members, fields, forceOptional = false) {
  for (const member of members) {
    if (!ts.isPropertySignature(member)) continue
    const fieldName = getPropertyNameText(member.name)
    if (!fieldName) continue
    fields.set(fieldName, {
      optional: forceOptional || Boolean(member.questionToken),
    })
  }
}

function extractTypeRefName(typeNode) {
  if (!ts.isTypeReferenceNode(typeNode)) return null
  const { typeName } = typeNode
  if (ts.isIdentifier(typeName)) return typeName.text
  if (ts.isQualifiedName(typeName)) return typeName.right.text
  return null
}

/**
 * 解析 TypeNode 中的对象字段与展开基类（支持 TypeLiteral、TypeReference、`Partial<T>`、
 * 括号包裹与交叉类型 `A & B`）。
 */
function collectTypeNodeShape(typeNode, fields, extendsList, partialBases, forceOptional = false) {
  if (!typeNode) return
  if (ts.isParenthesizedTypeNode(typeNode)) {
    collectTypeNodeShape(typeNode.type, fields, extendsList, partialBases, forceOptional)
    return
  }
  if (ts.isIntersectionTypeNode(typeNode)) {
    for (const part of typeNode.types) {
      collectTypeNodeShape(part, fields, extendsList, partialBases, forceOptional)
    }
    return
  }
  if (ts.isTypeLiteralNode(typeNode)) {
    extractMembersToMap(typeNode.members, fields, forceOptional)
    return
  }
  if (ts.isTypeReferenceNode(typeNode)) {
    const refName = extractTypeRefName(typeNode)
    if (refName === "Partial" && typeNode.typeArguments?.length === 1) {
      collectTypeNodeShape(typeNode.typeArguments[0], fields, extendsList, partialBases, true)
      return
    }
    if (refName) {
      if (forceOptional) {
        partialBases.push(refName)
      } else {
        extendsList.push(refName)
      }
    }
  }
}

/**
 * 使用 TypeScript Compiler API 解析 TS 源码中所有 `export interface` 与 `export type` 声明。
 * （保留函数名 `parseTsInterfaces` 以兼容既有导入与测试，同时返回 `kind: "interface" | "type"`。）
 */
export function parseTsInterfaces(sourceText, fileName = "virtual.ts") {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const map = new Map()

  for (const stmt of sf.statements) {
    if (!hasExportModifier(stmt)) continue

    if (ts.isInterfaceDeclaration(stmt)) {
      const name = stmt.name.text
      const extendsList = []
      if (stmt.heritageClauses) {
        for (const clause of stmt.heritageClauses) {
          if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue
          for (const expr of clause.types) {
            if (ts.isIdentifier(expr.expression)) {
              extendsList.push(expr.expression.text)
            } else if (ts.isPropertyAccessExpression(expr.expression)) {
              extendsList.push(expr.expression.name.text)
            }
          }
        }
      }
      const fields = new Map()
      extractMembersToMap(stmt.members, fields, false)
      map.set(name, {
        name,
        kind: "interface",
        extendsList,
        partialBases: [],
        fields,
        isObjectLike: true,
      })
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      const name = stmt.name.text
      const extendsList = []
      const partialBases = []
      const fields = new Map()
      collectTypeNodeShape(stmt.type, fields, extendsList, partialBases, false)
      const isObjectLike = fields.size > 0 || extendsList.length > 0 || partialBases.length > 0
      map.set(name, {
        name,
        kind: "type",
        extendsList,
        partialBases,
        fields,
        isObjectLike,
      })
    }
  }

  return map
}

/** 别名导出，显式表达同时覆盖 `export interface` 与 `export type`。 */
export const parseTsDeclarations = parseTsInterfaces

/** 展开 interface 或对象型 type alias 的全部有效字段（包含 extends / `&` / `Partial<Base>` 祖先链）。 */
export function resolveEffectiveFields(name, declMap, visited = new Set()) {
  if (visited.has(name)) return new Map()
  visited.add(name)
  const decl = declMap.get(name)
  if (!decl) return new Map()
  const merged = new Map()
  for (const base of decl.extendsList ?? []) {
    for (const [k, v] of resolveEffectiveFields(base, declMap, visited)) {
      merged.set(k, v)
    }
  }
  for (const base of decl.partialBases ?? []) {
    for (const [k] of resolveEffectiveFields(base, declMap, visited)) {
      if (!merged.has(k)) {
        merged.set(k, { optional: true })
      }
    }
  }
  for (const [k, v] of decl.fields) {
    merged.set(k, v)
  }
  return merged
}

/** 扫描 Rust 源码中所有含 `#[serde(flatten)]` 字段的 struct。 */
export function scanRustFlattenedStructs(rsRoot) {
  const files = walkFiles(rsRoot, (_full, name) => name.endsWith(".rs"))
  const hits = []
  const structRe = /(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Z][A-Za-z0-9_]*)(?:<[^>{]*>)?\s*\{/g
  for (const filePath of files) {
    const text = fs.readFileSync(filePath, "utf8")
    if (!text.includes("flatten")) continue
    structRe.lastIndex = 0
    let m
    while ((m = structRe.exec(text)) !== null) {
      const structName = m[1]
      const openIdx = m.index + m[0].length - 1
      let depth = 0
      let closeIdx = -1
      for (let i = openIdx; i < text.length; i++) {
        if (text[i] === "{") depth++
        else if (text[i] === "}") {
          depth--
          if (depth === 0) {
            closeIdx = i
            break
          }
        }
      }
      if (closeIdx < 0) continue
      const body = text.slice(openIdx + 1, closeIdx)
      if (!/serde\([^)]*\bflatten\b/.test(body)) continue
      const flattenedFields = []
      const fieldRe = /#\[serde\([^)]*\bflatten\b[^)]*\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*:/g
      let fm
      while ((fm = fieldRe.exec(body)) !== null) {
        flattenedFields.push(fm[1])
      }
      if (flattenedFields.length > 0) {
        hits.push({
          file: path.relative(rsRoot, filePath).replaceAll("\\", "/"),
          structName,
          flattenedFields,
        })
      }
    }
  }
  return hits
}

function isProductionTsFile(name) {
  if (!name.endsWith(".ts") && !name.endsWith(".tsx")) return false
  if (
    name.endsWith(".spec.ts")
    || name.endsWith(".spec.tsx")
    || name.endsWith(".test.ts")
    || name.endsWith(".test.tsx")
    || name.endsWith(".bench.ts")
    || name.endsWith(".bench.tsx")
    || name.endsWith(".d.ts")
  ) {
    return false
  }
  return true
}

/**
 * 使用 TypeScript Compiler API 扫描单份源码中绕过 `invokeTyped` 的裸 `@tauri-apps/api/core` `invoke()` 导入或调用。
 */
export function findRawInvokeViolationsInSource(sourceText, relPath) {
  const scriptKind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, scriptKind)
  const violations = []
  const importedInvokeLocalNames = new Set()
  const importedCoreNamespaces = new Set()

  function visit(node) {
    if (
      ts.isImportDeclaration(node)
      && ts.isStringLiteral(node.moduleSpecifier)
      && node.moduleSpecifier.text === "@tauri-apps/api/core"
    ) {
      const bindings = node.importClause?.namedBindings
      if (bindings && ts.isNamedImports(bindings)) {
        for (const spec of bindings.elements) {
          const importedName = spec.propertyName ? spec.propertyName.text : spec.name.text
          if (importedName === "invoke") {
            const localName = spec.name.text
            importedInvokeLocalNames.add(localName)
            const { line } = sf.getLineAndCharacterOfPosition(spec.getStart(sf))
            violations.push({
              file: relPath,
              line: line + 1,
              reason: `disallowed import of raw invoke ("${localName}") from "@tauri-apps/api/core"; use invokeTyped from "@/lib/tauri-ipc-contracts.generated"`,
            })
          }
        }
      } else if (bindings && ts.isNamespaceImport(bindings)) {
        importedCoreNamespaces.add(bindings.name.text)
      }
    }

    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression)) {
        const callee = node.expression.text
        if (callee === "invoke" || importedInvokeLocalNames.has(callee)) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
          violations.push({
            file: relPath,
            line: line + 1,
            reason: `disallowed raw ${callee}() call bypassing invokeTyped`,
          })
        }
      } else if (
        ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression)
        && importedCoreNamespaces.has(node.expression.expression.text)
        && node.expression.name.text === "invoke"
      ) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        violations.push({
          file: relPath,
          line: line + 1,
          reason: `disallowed namespace ${node.expression.expression.text}.invoke() call bypassing invokeTyped`,
        })
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/** 扫描生产目录 `src/` 下所有绕过 `invokeTyped` 的裸 `invoke()`。 */
export function scanRawInvokeCalls(rootDir = DEFAULT_ROOT, allowlist = RAW_INVOKE_ALLOWLIST) {
  const srcRoot = path.join(rootDir, "src")
  const files = walkFiles(srcRoot, (_full, name) => isProductionTsFile(name))
  const violations = []
  for (const filePath of files) {
    const rel = path.relative(rootDir, filePath).replaceAll("\\", "/")
    if (allowlist.has(rel)) continue
    const text = fs.readFileSync(filePath, "utf8")
    if (!text.includes("invoke") && !text.includes("@tauri-apps/api/core")) continue
    violations.push(...findRawInvokeViolationsInSource(text, rel))
  }
  return { scannedFileCount: files.length, violations }
}

function snakeToCamel(s) {
  return s.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase())
}

export function runIpcWireParityCheck(rootDir = DEFAULT_ROOT) {
  const genPath = path.join(rootDir, "src", "lib", "tauri-ipc-contracts.generated.ts")
  const rsRoot = path.join(rootDir, "src-tauri", "src")
  const commandsDir = path.join(rootDir, "src", "commands")

  const genText = fs.readFileSync(genPath, "utf8")
  const genDecls = parseTsInterfaces(genText, genPath)
  const errors = []

  let generatedInterfaceCount = 0
  let generatedTypeCount = 0
  for (const decl of genDecls.values()) {
    if (decl.kind === "interface") generatedInterfaceCount++
    else if (decl.kind === "type") generatedTypeCount++
  }

  // 1. 校验所有出现在生成契约中的 Rust #[serde(flatten)] 结构体都已展平（支持 interface 与 type）
  const flattenedStructs = scanRustFlattenedStructs(rsRoot)
  let checkedFlattenCount = 0
  for (const item of flattenedStructs) {
    const genDecl = genDecls.get(item.structName)
    if (!genDecl) continue
    checkedFlattenCount++
    for (const rawField of item.flattenedFields) {
      const camel = snakeToCamel(rawField)
      if (genDecl.fields.has(rawField) || genDecl.fields.has(camel)) {
        errors.push(
          `[flatten-drift] Rust ${item.file}::${item.structName} flattens "${rawField}", but generated TS ${genDecl.kind} still declares nested property "${genDecl.fields.has(camel) ? camel : rawField}"`,
        )
      }
    }
    const baseCount = (genDecl.extendsList?.length ?? 0) + (genDecl.partialBases?.length ?? 0)
    if (baseCount === 0) {
      errors.push(
        `[flatten-missing-extends] Rust ${item.file}::${item.structName} uses #[serde(flatten)], but generated TS ${genDecl.kind} has no extends / & base`,
      )
    }
  }

  // 2. 校验 src/commands/*.ts 与 generated DTO（interface + 对象型 type）零字段漂移
  const commandFiles = walkFiles(
    commandsDir,
    (_full, name) => isProductionTsFile(name),
  )
  let checkedWrapperCount = 0
  for (const filePath of commandFiles) {
    const rel = path.relative(rootDir, filePath).replaceAll("\\", "/")
    const localText = fs.readFileSync(filePath, "utf8")
    const localDecls = parseTsInterfaces(localText, filePath)
    // Merge generated map as fallback for extends / intersection resolution
    const combinedLocal = new Map([...genDecls, ...localDecls])
    for (const [name, localDecl] of localDecls) {
      const genDecl = genDecls.get(name)
      if (!genDecl) continue
      if (!localDecl.isObjectLike || !genDecl.isObjectLike) continue
      checkedWrapperCount++
      const localFields = resolveEffectiveFields(name, combinedLocal)
      const genFields = resolveEffectiveFields(name, genDecls)
      const localOnly = [...localFields.keys()].filter((k) => !genFields.has(k))
      const genOnly = [...genFields.keys()].filter((k) => !localFields.has(k))
      if (localOnly.length > 0 || genOnly.length > 0) {
        errors.push(
          `[wrapper-drift] ${rel}::${name} differs from tauri-ipc-contracts.generated.ts (localOnly=[${localOnly.join(", ")}], genOnly=[${genOnly.join(", ")}])`,
        )
      }
    }
  }

  // 3. 禁止生产目录新增绕过 invokeTyped 的裸 invoke()
  const rawInvokeScan = scanRawInvokeCalls(rootDir)
  for (const v of rawInvokeScan.violations) {
    errors.push(`[raw-invoke-forbidden] ${v.file}:${v.line}: ${v.reason}`)
  }

  return {
    ok: errors.length === 0,
    generatedInterfaceCount,
    generatedTypeCount,
    checkedFlattenCount,
    checkedWrapperCount,
    scannedProdTsFiles: rawInvokeScan.scannedFileCount,
    rawInvokeViolations: rawInvokeScan.violations.length,
    errors,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const res = runIpcWireParityCheck()
  if (res.ok) {
    console.log(
      `[ipc-wire-parity] PASS: interfaces=${res.generatedInterfaceCount}, types=${res.generatedTypeCount}, flattenStructs=${res.checkedFlattenCount}, commandWrappers=${res.checkedWrapperCount}, prodTsFiles=${res.scannedProdTsFiles}, rawInvokeViolations=0, drifts=0`,
    )
  } else {
    for (const e of res.errors) console.error(`[ipc-wire-parity] FAIL: ${e}`)
    process.exit(1)
  }
}
