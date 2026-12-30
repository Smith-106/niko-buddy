#!/usr/bin/env node
// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * check-ipc-wire-parity.mjs — Rust ↔ TypeScript IPC 线协议字段对账守卫
 *
 * 永久防线，杜绝「Rust 侧 #[serde(flatten)] / 字段重命名与前端 TS 契约漂移、Mock 单测自证假绿」：
 *   1. 全仓扫描 src-tauri/src 全部 #[serde(flatten)] 结构体，凡出现在
 *      src/lib/tauri-ipc-contracts.generated.ts 的 DTO，必须已展平为 extends / &，
 *      严禁把被展平的字段名生成为嵌套属性；
 *   2. 扫描 src/commands/*.ts（命令封装层）所有与 generated 同名的 exported interface，
 *      解析 extends 继承链后比对有效字段集，要求 100% 零漂移。
 */

import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const DEFAULT_ROOT = path.resolve(import.meta.dirname, "..")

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

/** 解析 TS 文件中的所有 `export interface Name [extends A, B] { ... }` 声明。 */
export function parseTsInterfaces(sourceText) {
  const map = new Map()
  const re = /export\s+interface\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+extends\s+([^{]+))?\s*\{([^}]*)\}/g
  let m
  while ((m = re.exec(sourceText)) !== null) {
    const name = m[1]
    const extendsList = m[2]
      ? m[2]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : []
    const fields = new Map()
    const body = m[3]
    for (const fm of body.matchAll(/^\s*(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))(\?)?\s*:/gm)) {
      const fieldName = fm[1] || fm[2]
      const optional = Boolean(fm[3])
      fields.set(fieldName, { optional })
    }
    map.set(name, { name, extendsList, fields })
  }
  return map
}

/** 展开 interface 的全部有效字段（包含 extends 祖先链）。 */
export function resolveEffectiveFields(name, interfaceMap, visited = new Set()) {
  if (visited.has(name)) return new Map()
  visited.add(name)
  const decl = interfaceMap.get(name)
  if (!decl) return new Map()
  const merged = new Map()
  for (const base of decl.extendsList) {
    for (const [k, v] of resolveEffectiveFields(base, interfaceMap, visited)) {
      merged.set(k, v)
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

function snakeToCamel(s) {
  return s.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase())
}

export function runIpcWireParityCheck(rootDir = DEFAULT_ROOT) {
  const genPath = path.join(rootDir, "src", "lib", "tauri-ipc-contracts.generated.ts")
  const rsRoot = path.join(rootDir, "src-tauri", "src")
  const commandsDir = path.join(rootDir, "src", "commands")

  const genText = fs.readFileSync(genPath, "utf8")
  const genIfaces = parseTsInterfaces(genText)
  const errors = []

  // 1. 校验所有出现在生成契约中的 Rust #[serde(flatten)] 结构体都已展平
  const flattenedStructs = scanRustFlattenedStructs(rsRoot)
  let checkedFlattenCount = 0
  for (const item of flattenedStructs) {
    const genDecl = genIfaces.get(item.structName)
    if (!genDecl) continue
    checkedFlattenCount++
    for (const rawField of item.flattenedFields) {
      const camel = snakeToCamel(rawField)
      if (genDecl.fields.has(rawField) || genDecl.fields.has(camel)) {
        errors.push(
          `[flatten-drift] Rust ${item.file}::${item.structName} flattens "${rawField}", but generated TS interface still declares nested property "${genDecl.fields.has(camel) ? camel : rawField}"`,
        )
      }
    }
    if (genDecl.extendsList.length === 0) {
      errors.push(
        `[flatten-missing-extends] Rust ${item.file}::${item.structName} uses #[serde(flatten)], but generated TS interface has no extends base`,
      )
    }
  }

  // 2. 校验 src/commands/*.ts 与 generated DTO 零字段漂移
  const commandFiles = walkFiles(
    commandsDir,
    (_full, name) => name.endsWith(".ts") && !name.endsWith(".spec.ts") && !name.endsWith(".d.ts"),
  )
  let checkedWrapperCount = 0
  for (const filePath of commandFiles) {
    const rel = path.relative(rootDir, filePath).replaceAll("\\", "/")
    const localText = fs.readFileSync(filePath, "utf8")
    const localIfaces = parseTsInterfaces(localText)
    // Merge generated map as fallback for extends resolution when local interface extends another local/generated interface
    const combinedLocal = new Map([...genIfaces, ...localIfaces])
    for (const [name] of localIfaces) {
      if (!genIfaces.has(name)) continue
      checkedWrapperCount++
      const localFields = resolveEffectiveFields(name, combinedLocal)
      const genFields = resolveEffectiveFields(name, genIfaces)
      const localOnly = [...localFields.keys()].filter((k) => !genFields.has(k))
      const genOnly = [...genFields.keys()].filter((k) => !localFields.has(k))
      if (localOnly.length > 0 || genOnly.length > 0) {
        errors.push(
          `[wrapper-drift] ${rel}::${name} differs from tauri-ipc-contracts.generated.ts (localOnly=[${localOnly.join(", ")}], genOnly=[${genOnly.join(", ")}])`,
        )
      }
    }
  }

  return {
    ok: errors.length === 0,
    checkedFlattenCount,
    checkedWrapperCount,
    errors,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const res = runIpcWireParityCheck()
  if (res.ok) {
    console.log(
      `[ipc-wire-parity] PASS: flattenStructs=${res.checkedFlattenCount}, commandWrappers=${res.checkedWrapperCount}, drifts=0`,
    )
  } else {
    for (const e of res.errors) console.error(`[ipc-wire-parity] FAIL: ${e}`)
    process.exit(1)
  }
}
