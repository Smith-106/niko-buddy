#!/usr/bin/env node
/**
 * gen-tauri-ipc-types.mjs — Rust ↔ TypeScript IPC 契约与 DTO 确定性代码生成器 (D3.2)
 *
 * 从 `src-tauri/src/lib.rs` 的 `generate_handler![...]` 注册真源与全部 Rust `#[tauri::command]`
 * 函数及 `#[derive(Serialize / Deserialize)]` 结构体/枚举声明出发，自动生成强类型 TypeScript
 * 契约文件 `src/lib/tauri-ipc-contracts.generated.ts`：
 *   - 全部已注册 Tauri IPC 命令的参数类型、返回类型映射 (`TauriIpcCommandContracts`)；
 *   - 传递引用的 Rust Serde DTO 结构体与枚举 (`IpcDto...` / 原名导出)；
 *   - 强类型调用入口 `invokeTyped<K extends TauriIpcCommandName>(cmd, args?)`；
 *   - 确定性字典序输出，零外部依赖，支持 `--check` 临时路径字节级防漂移门禁。
 *
 * 用法：
 *   node scripts/gen-tauri-ipc-types.mjs
 *   node scripts/gen-tauri-ipc-types.mjs --out <path>
 *   node scripts/gen-tauri-ipc-types.mjs --check
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, mkdtempSync, rmSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import { parseRegisteredHandlers } from "./gen-tauri-commands-doc.mjs"

const DEFAULT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const DEFAULT_OUT_REL = "src/lib/tauri-ipc-contracts.generated.ts"

const HOST_INJECTED_TYPES = [
  "AppHandle",
  "tauri::AppHandle",
  "Window",
  "tauri::Window",
  "WebviewWindow",
  "tauri::WebviewWindow",
  "State",
  "tauri::State",
]

function walkRsFiles(dir, acc = []) {
  if (!existsSync(dir)) return acc
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      walkRsFiles(full, acc)
    } else if (entry.endsWith(".rs") && !entry.endsWith("_tests.rs")) {
      acc.push(full)
    }
  }
  return acc
}

/** 剥离 Rust 源码中的 `#[cfg(test)] mod ... { ... }` 块（括号平衡扫描，正确跳过字面量与注释）。 */
function skipRustRawString(src, i) {
  let j = i
  if (src[j] === "b") j++
  if (src[j] !== "r") return -1
  j++
  let hashes = 0
  while (j < src.length && src[j] === "#") {
    hashes++
    j++
  }
  if (src[j] !== '"') return -1
  j++
  while (j < src.length) {
    if (src[j] === '"') {
      let ok = true
      for (let h = 0; h < hashes; h++) {
        if (src[j + 1 + h] !== "#") {
          ok = false
          break
        }
      }
      if (ok) return j + 1 + hashes
    }
    j++
  }
  return src.length
}

function skipRustCharLiteral(src, i) {
  let j = i
  if (src[j] === "b") j++
  if (src[j] !== "'") return -1
  if (src[j + 1] === "\\") {
    // Escaped char literal: '\'', '\"', '\\', '\n', '\x7f', '\u{1234}'
    let k = j + 2
    while (k < src.length && src[k] !== "'" && src[k] !== "\n") {
      if (src[k] === "\\") k += 2
      else k++
      if (k - j > 16) return -1
    }
    return k < src.length && src[k] === "'" ? k + 1 : -1
  }
  // Single non-newline char literal: 'a', '"'
  if (j + 2 < src.length && src[j + 1] !== "\n" && src[j + 1] !== "'" && src[j + 2] === "'") {
    return j + 3
  }
  return -1
}

function stripTestModules(src) {
  let out = ""
  let i = 0
  while (i < src.length) {
    const idx = src.indexOf("#[cfg(test)]", i)
    if (idx < 0) {
      out += src.slice(i)
      break
    }
    out += src.slice(i, idx)
    const braceStart = src.indexOf("{", idx)
    const semiPos = src.indexOf(";", idx)
    if (semiPos >= 0 && (braceStart < 0 || semiPos < braceStart)) {
      i = semiPos + 1
      continue
    }
    if (braceStart < 0) break
    let depth = 0
    let j = braceStart
    let inStr = false
    let esc = false
    for (; j < src.length; j++) {
      const ch = src[j]
      if (inStr) {
        if (esc) esc = false
        else if (ch === "\\") esc = true
        else if (ch === '"') inStr = false
        continue
      }
      const rawEnd = skipRustRawString(src, j)
      if (rawEnd >= 0) {
        j = rawEnd - 1
        continue
      }
      const charEnd = skipRustCharLiteral(src, j)
      if (charEnd >= 0) {
        j = charEnd - 1
        continue
      }
      if (ch === "/" && src[j + 1] === "/") {
        while (j < src.length && src[j] !== "\n") j++
        continue
      }
      if (ch === '"') {
        inStr = true
        continue
      }
      if (ch === "{") depth++
      else if (ch === "}") {
        depth--
        if (depth === 0) {
          j++
          break
        }
      }
    }
    i = j
  }
  return out
}

/** 剥离行注释与块注释（保留普通字符串、原始字符串与字符字面量）。 */
function stripRustComments(src) {
  let out = ""
  let i = 0
  let inStr = false
  let esc = false
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (inStr) {
      out += ch
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') inStr = false
      i++
      continue
    }
    const rawEnd = skipRustRawString(src, i)
    if (rawEnd >= 0) {
      out += src.slice(i, rawEnd)
      i = rawEnd
      continue
    }
    const charEnd = skipRustCharLiteral(src, i)
    if (charEnd >= 0) {
      out += src.slice(i, charEnd)
      i = charEnd
      continue
    }
    if (ch === '"') {
      inStr = true
      out += ch
      i++
      continue
    }
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      let depth = 1
      while (i < src.length && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth++
          i += 2
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth--
          i += 2
        } else {
          i++
        }
      }
      continue
    }
    out += ch
    i++
  }
  return out
}

export function snakeToCamel(name) {
  return name.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase())
}

function toPascalCase(name) {
  return name.replace(/(^|_)([a-z0-9])/g, (_, __, ch) => ch.toUpperCase())
}

function toKebabCase(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/_/g, "-")
    .toLowerCase()
}

function toSnakeCase(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
}

function applyRenameRule(name, rule) {
  switch (rule) {
    case "camelCase": {
      const camel = snakeToCamel(name)
      return camel ? camel[0].toLowerCase() + camel.slice(1) : camel
    }
    case "snake_case":
      return toSnakeCase(name)
    case "PascalCase":
      return toPascalCase(name)
    case "kebab-case":
      return toKebabCase(name)
    case "lowercase":
      return name.toLowerCase()
    case "UPPERCASE":
      return name.toUpperCase()
    default:
      return name
  }
}

/** 按顶层逗号分割泛型/参数/字段列表（感知 <> () [] {}）。 */
export function splitTopLevel(input, delimiter = ",") {
  const parts = []
  let depthAngle = 0
  let depthParen = 0
  let depthBracket = 0
  let depthBrace = 0
  let start = 0
  let inStr = false
  let esc = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      continue
    }
    if (ch === "<") depthAngle++
    else if (ch === ">" && depthAngle > 0) depthAngle--
    else if (ch === "(") depthParen++
    else if (ch === ")" && depthParen > 0) depthParen--
    else if (ch === "[") depthBracket++
    else if (ch === "]" && depthBracket > 0) depthBracket--
    else if (ch === "{") depthBrace++
    else if (ch === "}" && depthBrace > 0) depthBrace--
    else if (
      ch === delimiter &&
      depthAngle === 0 &&
      depthParen === 0 &&
      depthBracket === 0 &&
      depthBrace === 0
    ) {
      parts.push(input.slice(start, i))
      start = i + 1
    }
  }
  const tail = input.slice(start)
  if (tail.trim()) parts.push(tail)
  return parts
}

function findMatchingDelim(src, openIdx, openCh, closeCh) {
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      continue
    }
    if (ch === openCh) depth++
    else if (ch === closeCh) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function extractGenericInner(typeStr, wrapperNames) {
  const trimmed = typeStr.trim()
  for (const w of wrapperNames) {
    const re = new RegExp(`^(?:[\\w:]+::)?${w}\\s*<([\\s\\S]+)>$`)
    const m = trimmed.match(re)
    if (m) return m[1].trim()
  }
  return null
}

function isHostInjectedParam(typeStr) {
  const clean = typeStr.replace(/&\s*(?:'\w+\s*)?(?:mut\s+)?/, "").trim()
  const base = clean.replace(/<[\s\S]*$/, "").trim()
  return HOST_INJECTED_TYPES.some((h) => base === h || base.endsWith(`::${h}`))
}

/** 将 Rust 类型表达式转换为合法 TypeScript 类型表达式，并收集被引用的自定义标识符。 */
export function rustTypeToTs(rawType, knownDtos, usedDtos) {
  let t = rawType.replace(/\s+/g, " ").trim()
  t = t.replace(/^&\s*(?:'\w+\s*)?(?:mut\s+)?/, "").trim()
  if (!t || t === "()") return "void"

  // Result<T, E> -> T (Tauri 自动解包 Ok 分支)
  const resultInner = extractGenericInner(t, ["Result"])
  if (resultInner !== null) {
    const args = splitTopLevel(resultInner)
    return rustTypeToTs(args[0] ?? "()", knownDtos, usedDtos)
  }

  // Option<T> -> T | null
  const optionInner = extractGenericInner(t, ["Option"])
  if (optionInner !== null) {
    const innerTs = rustTypeToTs(optionInner, knownDtos, usedDtos)
    return innerTs.includes(" | null") ? innerTs : `${innerTs} | null`
  }

  // Vec<T> / [T] / Box<[T]> -> T[]
  const vecInner = extractGenericInner(t, ["Vec", "VecDeque", "HashSet", "BTreeSet"])
  if (vecInner !== null) {
    const innerTs = rustTypeToTs(vecInner, knownDtos, usedDtos)
    return innerTs.includes(" | ") ? `Array<${innerTs}>` : `${innerTs}[]`
  }

  // Box<T> / Arc<T> -> T
  const boxInner = extractGenericInner(t, ["Box", "Arc", "Cow"])
  if (boxInner !== null) {
    const args = splitTopLevel(boxInner)
    const target = args.length > 1 && args[0].trim().startsWith("'") ? args[1] : args[0]
    return rustTypeToTs(target ?? "unknown", knownDtos, usedDtos)
  }

  // tauri::ipc::Channel<T> / Channel<T> -> Channel<T>
  const channelInner = extractGenericInner(t, ["Channel"])
  if (channelInner !== null) {
    const innerTs = rustTypeToTs(channelInner, knownDtos, usedDtos)
    return `Channel<${innerTs}>`
  }

  // HashMap<K, V> / BTreeMap<K, V> -> Record<K, V>
  const mapInner = extractGenericInner(t, ["HashMap", "BTreeMap", "IndexMap"])
  if (mapInner !== null) {
    const args = splitTopLevel(mapInner)
    const kTs = rustTypeToTs(args[0] ?? "String", knownDtos, usedDtos)
    const vTs = rustTypeToTs(args[1] ?? "Value", knownDtos, usedDtos)
    const safeKey = kTs === "string" || kTs === "number" ? kTs : "string"
    return `Record<${safeKey}, ${vTs}>`
  }

  // Tuple (A, B) -> [A, B]
  if (t.startsWith("(") && t.endsWith(")")) {
    const elems = splitTopLevel(t.slice(1, -1)).map((e) => rustTypeToTs(e, knownDtos, usedDtos))
    return `[${elems.join(", ")}]`
  }

  // Primitives & std types
  const simple = t.replace(/^[\w:]+::/, "")
  switch (simple) {
    case "String":
    case "str":
    case "PathBuf":
    case "Path":
    case "char":
      return "string"
    case "bool":
      return "boolean"
    case "i8":
    case "i16":
    case "i32":
    case "i64":
    case "i128":
    case "isize":
    case "u8":
    case "u16":
    case "u32":
    case "u64":
    case "u128":
    case "usize":
    case "f32":
    case "f64":
      return "number"
    case "Value":
      return "unknown"
    case "Map":
      return "Record<string, unknown>"
    default:
      break
  }

  // Custom struct/enum or type alias (strip module path + generic params)
  const ident = simple.replace(/<[\s\S]*$/, "").trim()
  if (/^[A-Z][A-Za-z0-9_]*$/.test(ident)) {
    const aliased = typeof knownDtos.get === "function" ? knownDtos.get(`__alias__:${ident}`) : undefined
    if (typeof aliased === "string") {
      return rustTypeToTs(aliased, knownDtos, usedDtos)
    }
    if (knownDtos.has(ident)) {
      usedDtos.add(ident)
      return ident
    }
  }
  return "unknown"
}

/** 扫描全部 Rust 源文件中的 #[derive(...Serialize/Deserialize...)] struct 与 enum，以及顶层 pub type 别名。 */
function collectRustDtos(rsFiles) {
  const dtos = new Map()
  const itemRe = /((?:#\[[^\]]*\]\s*)+)(?:pub(?:\([^)]*\))?\s+)?(struct|enum)\s+([A-Z][A-Za-z0-9_]*)(?:<[^>{]*>)?\s*\{/g
  const aliasRe = /(?:^|\n)\s*pub(?:\([^)]*\))?\s+type\s+([A-Z][A-Za-z0-9_]*)\s*=\s*([^;\n]+);/g

  for (const file of rsFiles) {
    const clean = stripRustComments(stripTestModules(readFileSync(file, "utf8")))
    let m
    while ((m = itemRe.exec(clean)) !== null) {
      const attrs = m[1]
      const kind = m[2]
      const name = m[3]
      if (!/Serialize|Deserialize/.test(attrs)) continue
      const openBrace = clean.indexOf("{", m.index + m[0].length - 1)
      const closeBrace = findMatchingDelim(clean, openBrace, "{", "}")
      if (closeBrace < 0) continue
      const body = clean.slice(openBrace + 1, closeBrace)
      const renameAllMatch = attrs.match(/serde\([^)]*rename_all\s*=\s*"([^"]+)"/)
      const renameAll = renameAllMatch ? renameAllMatch[1] : null
      const tagMatch = attrs.match(/serde\([^)]*tag\s*=\s*"([^"]+)"/)
      const tag = tagMatch ? tagMatch[1] : null
      const untagged = /serde\([^)]*\buntagged\b/.test(attrs)
      const hasDeserialize = /\bDeserialize\b/.test(attrs)

      // Prefer first public struct/enum definition deterministically (sorted files)
      if (!dtos.has(name)) {
        dtos.set(name, { kind, name, body, renameAll, tag, untagged, hasDeserialize, file })
      }
    }
    let am
    while ((am = aliasRe.exec(clean)) !== null) {
      const aliasName = am[1]
      const target = am[2].trim()
      if (!dtos.has(`__alias__:${aliasName}`)) {
        dtos.set(`__alias__:${aliasName}`, target)
      }
    }
  }
  return dtos
}

/** 解析 struct 字段列表（支持 #[serde(flatten)] 展平）。 */
function parseStructFields(dto, knownDtos, usedDtos, isInputDto = false) {
  const fields = []
  const flattened = []
  const rawEntries = splitTopLevel(dto.body, ",")
  for (const raw of rawEntries) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const attrs = []
    let rest = trimmed
    while (rest.startsWith("#[")) {
      const end = findMatchingDelim(rest, 1, "[", "]")
      if (end < 0) break
      attrs.push(rest.slice(0, end + 1))
      rest = rest.slice(end + 1).trim()
    }
    const attrBlob = attrs.join(" ")
    if (/serde\([^)]*\bskip\b/.test(attrBlob)) continue
    rest = rest.replace(/^pub(?:\([^)]*\))?\s+/, "").trim()
    const colonIdx = rest.indexOf(":")
    if (colonIdx < 0) continue
    let fieldName = rest.slice(0, colonIdx).trim().replace(/^r#/, "")
    const fieldTypeRaw = rest.slice(colonIdx + 1).trim()
    const isFlatten = /serde\([^)]*\bflatten\b/.test(attrBlob)
    if (isFlatten) {
      const optionInner = extractGenericInner(fieldTypeRaw, ["Option"])
      if (optionInner !== null) {
        const innerTs = rustTypeToTs(optionInner, knownDtos, usedDtos)
        flattened.push({ tsType: `Partial<${innerTs}>`, canExtend: false })
      } else {
        const tsType = rustTypeToTs(fieldTypeRaw, knownDtos, usedDtos)
        const targetDto = knownDtos instanceof Map ? knownDtos.get(tsType) : null
        flattened.push({ tsType, canExtend: targetDto?.kind === "struct" })
      }
      continue
    }
    const explicitRename = attrBlob.match(/serde\([^)]*\brename\s*=\s*"([^"]+)"/)
    if (explicitRename) {
      fieldName = explicitRename[1]
    } else if (dto.renameAll) {
      fieldName = applyRenameRule(fieldName, dto.renameAll)
    }
    const optionInner = extractGenericInner(fieldTypeRaw, ["Option"])
    const isOption = optionInner !== null
    const hasDefault = /serde\([^)]*\bdefault\b/.test(attrBlob)
    const hasSkipNone = /serde\([^)]*skip_serializing_if\s*=\s*"Option::is_none"/.test(attrBlob)
    let tsType
    let optional
    if (isOption && hasSkipNone) {
      // Rust 省略 None 字段（不序列化 null），但作为输入 DTO 时仍可能接收 null
      const innerTs = rustTypeToTs(optionInner, knownDtos, usedDtos)
      tsType = isInputDto ? (innerTs.includes(" | null") ? innerTs : `${innerTs} | null`) : innerTs
      optional = true
    } else if (isOption) {
      tsType = rustTypeToTs(fieldTypeRaw, knownDtos, usedDtos)
      // 仅出参（response-only）DTO 的 Option<T> 无 skip_serializing_if 时 Serde 必输出 key: null，永不省略
      optional = isInputDto
    } else {
      tsType = rustTypeToTs(fieldTypeRaw, knownDtos, usedDtos)
      optional = isInputDto && hasDefault
    }
    fields.push({
      name: fieldName,
      optional,
      tsType,
    })
  }
  return { fields, flattened }
}

/** 解析 enum 变体。 */
function parseEnumType(dto, knownDtos, usedDtos) {
  const variants = splitTopLevel(dto.body, ",")
  const tsMembers = []
  for (const raw of variants) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const attrs = []
    let rest = trimmed
    while (rest.startsWith("#[")) {
      const end = findMatchingDelim(rest, 1, "[", "]")
      if (end < 0) break
      attrs.push(rest.slice(0, end + 1))
      rest = rest.slice(end + 1).trim()
    }
    const attrBlob = attrs.join(" ")
    if (/serde\([^)]*\bskip\b/.test(attrBlob)) continue
    const identMatch = rest.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*([\s\S]*)$/)
    if (!identMatch) continue
    const rawVariant = identMatch[1]
    const payload = identMatch[2].trim()
    const explicitRename = attrBlob.match(/serde\([^)]*\brename\s*=\s*"([^"]+)"/)
    const wireName = explicitRename
      ? explicitRename[1]
      : dto.renameAll
        ? applyRenameRule(rawVariant, dto.renameAll)
        : rawVariant
    const aliases = []
    const aliasRe = /serde\([^)]*\balias\s*=\s*"([^"]+)"/g
    let am
    while ((am = aliasRe.exec(attrBlob)) !== null) {
      if (am[1] !== wireName) aliases.push(am[1])
    }

    if (!payload || payload.startsWith("=")) {
      if (dto.untagged) {
        tsMembers.push("null")
      } else if (dto.tag) {
        tsMembers.push(`{ ${JSON.stringify(dto.tag)}: ${JSON.stringify(wireName)} }`)
      } else {
        tsMembers.push(JSON.stringify(wireName))
        for (const al of aliases) tsMembers.push(JSON.stringify(al))
      }
    } else if (payload.startsWith("{") && payload.endsWith("}")) {
      const { fields: innerFields, flattened: innerFlattened } = parseStructFields(
        { body: payload.slice(1, -1), renameAll: null },
        knownDtos,
        usedDtos,
        false,
      )
      const props = innerFields.map((f) => `${JSON.stringify(f.name)}${f.optional ? "?" : ""}: ${f.tsType}`)
      const flatParts = innerFlattened.map((item) => item.tsType)
      const mergeFlat = (objExpr) => (flatParts.length > 0 ? `(${[...flatParts, objExpr].join(" & ")})` : objExpr)
      if (dto.untagged) {
        tsMembers.push(mergeFlat(`{ ${props.join("; ")} }`))
      } else if (dto.tag) {
        tsMembers.push(
          mergeFlat(`{ ${JSON.stringify(dto.tag)}: ${JSON.stringify(wireName)}${props.length ? "; " + props.join("; ") : ""} }`),
        )
      } else {
        tsMembers.push(`{ ${JSON.stringify(wireName)}: ${mergeFlat(`{ ${props.join("; ")} }`)} }`)
      }
    } else if (payload.startsWith("(") && payload.endsWith(")")) {
      const elems = splitTopLevel(payload.slice(1, -1)).map((e) => rustTypeToTs(e, knownDtos, usedDtos))
      const valTs = elems.length === 1 ? elems[0] : `[${elems.join(", ")}]`
      if (dto.untagged) {
        tsMembers.push(valTs)
      } else {
        tsMembers.push(`{ ${JSON.stringify(wireName)}: ${valTs} }`)
      }
    }
  }
  return tsMembers.length > 0 ? tsMembers.join(" | ") : "unknown"
}

/** 扫描全部 `#[tauri::command]` 函数签名。 */
function collectTauriCommands(rsFiles) {
  const commands = new Map()
  const cmdAttrRe = /#\[tauri::command(?:\s*\(([^\]]*)\))?\]/g

  for (const file of rsFiles) {
    const clean = stripRustComments(stripTestModules(readFileSync(file, "utf8")))
    let m
    while ((m = cmdAttrRe.exec(clean)) !== null) {
      const attrArgs = m[1] ?? ""
      const keepSnake = /rename_all\s*=\s*"snake_case"/.test(attrArgs)
      const afterAttr = clean.slice(m.index + m[0].length)
      const fnMatch = afterAttr.match(/^\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*(?:<[^>]*>)?\s*\(/)
      if (!fnMatch) continue
      const fnName = fnMatch[1]
      const openParen = m.index + m[0].length + fnMatch[0].length - 1
      const closeParen = findMatchingDelim(clean, openParen, "(", ")")
      if (closeParen < 0) continue
      const paramsRaw = clean.slice(openParen + 1, closeParen)

      // Find return type up to `{` or `where`
      const afterParams = clean.slice(closeParen + 1)
      const braceIdx = afterParams.indexOf("{")
      const headerTail = braceIdx >= 0 ? afterParams.slice(0, braceIdx) : afterParams.slice(0, 200)
      const retMatch = headerTail.match(/->\s*([\s\S]*?)(?:\bwhere\b|$)/)
      const returnTypeRaw = retMatch ? retMatch[1].trim() : "()"

      const params = []
      for (const rawParam of splitTopLevel(paramsRaw, ",")) {
        const trimmed = rawParam.trim()
        if (!trimmed) continue
        // Strip leading attributes on parameter
        let rest = trimmed
        while (rest.startsWith("#[")) {
          const end = findMatchingDelim(rest, 1, "[", "]")
          if (end < 0) break
          rest = rest.slice(end + 1).trim()
        }
        const colonIdx = rest.indexOf(":")
        if (colonIdx < 0) continue
        const rawParamName = rest.slice(0, colonIdx).trim().replace(/^mut\s+/, "").replace(/^_/, "")
        const rawParamType = rest.slice(colonIdx + 1).trim()
        if (isHostInjectedParam(rawParamType)) continue
        const wireName = keepSnake ? rawParamName : snakeToCamel(rawParamName)
        const isOption = extractGenericInner(rawParamType, ["Option"]) !== null
        params.push({ wireName, rawParamType, optional: isOption })
      }

      if (!commands.has(fnName)) {
        commands.set(fnName, { name: fnName, params, returnTypeRaw, file })
      }
    }
  }
  return commands
}

export function buildTauriIpcContracts(options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_ROOT
  const libRs = readFileSync(join(rootDir, "src-tauri/src/lib.rs"), "utf8")
  const handlerMatch = libRs.match(/generate_handler!\[([\s\S]*?)\]\s*\)/)
  if (!handlerMatch) throw new Error("generate_handler! block not found in src-tauri/src/lib.rs")
  const registered = parseRegisteredHandlers(handlerMatch[1])

  const rsFiles = walkRsFiles(join(rootDir, "src-tauri/src"))
  const allDtos = collectRustDtos(rsFiles)
  const allCommands = collectTauriCommands(rsFiles)

  const usedDtos = new Set()
  const inputDtos = new Set()
  const sortedRegisteredNames = [...registered.keys()].sort()
  const commandEntries = []

  for (const name of sortedRegisteredNames) {
    const sig = allCommands.get(name)
    if (!sig) {
      commandEntries.push({ name, argsType: "Record<string, unknown>", resultType: "unknown", hasRequiredArgs: false })
      continue
    }
    const resultType = rustTypeToTs(sig.returnTypeRaw, allDtos, usedDtos)
    if (sig.params.length === 0) {
      commandEntries.push({ name, argsType: "Record<string, never>", resultType, hasRequiredArgs: false })
    } else {
      const propLines = sig.params.map((p) => {
        const argDtos = new Set()
        const tsType = rustTypeToTs(p.rawParamType, allDtos, argDtos)
        for (const d of argDtos) {
          usedDtos.add(d)
          inputDtos.add(d)
        }
        return `${JSON.stringify(p.wireName)}${p.optional ? "?" : ""}: ${tsType}`
      })
      const hasRequiredArgs = sig.params.some((p) => !p.optional)
      commandEntries.push({
        name,
        argsType: `{ ${propLines.join("; ")} }`,
        resultType,
        hasRequiredArgs,
      })
    }
  }

  // Transitive closure of input DTOs (so nested structs inside args keep optional Option<T> fields)
  const inputQueue = [...inputDtos]
  while (inputQueue.length > 0) {
    const dtoName = inputQueue.shift()
    const dto = allDtos.get(dtoName)
    if (!dto) continue
    const deps = new Set()
    if (dto.kind === "struct") parseStructFields(dto, allDtos, deps, true)
    else parseEnumType(dto, allDtos, deps)
    for (const dep of deps) {
      if (!inputDtos.has(dep)) {
        inputDtos.add(dep)
        inputQueue.push(dep)
      }
    }
  }

  // Transitive closure of referenced Rust DTOs
  const emittedDtoCode = new Map()
  const queue = [...usedDtos].sort()
  while (queue.length > 0) {
    const dtoName = queue.shift()
    if (emittedDtoCode.has(dtoName)) continue
    const dto = allDtos.get(dtoName)
    if (!dto) continue
    const newlyUsed = new Set()
    if (dto.kind === "struct") {
      const { fields, flattened } = parseStructFields(dto, allDtos, newlyUsed, inputDtos.has(dtoName))
      const bodyLines = fields.map((f) => `  ${JSON.stringify(f.name)}${f.optional ? "?" : ""}: ${f.tsType}`)
      const canExtendAll = flattened.length > 0 && flattened.every((item) => item.canExtend)
      if (flattened.length === 0) {
        emittedDtoCode.set(
          dtoName,
          bodyLines.length > 0
            ? `export interface ${dtoName} {\n${bodyLines.join("\n")}\n}`
            : `export type ${dtoName} = Record<string, never>`,
        )
      } else if (canExtendAll) {
        const bases = flattened.map((item) => item.tsType).join(", ")
        emittedDtoCode.set(
          dtoName,
          bodyLines.length > 0
            ? `export interface ${dtoName} extends ${bases} {\n${bodyLines.join("\n")}\n}`
            : `export interface ${dtoName} extends ${bases} {}`,
        )
      } else {
        const parts = flattened.map((item) => item.tsType)
        if (bodyLines.length > 0) parts.push(`{\n${bodyLines.join("\n")}\n}`)
        emittedDtoCode.set(dtoName, `export type ${dtoName} = ${parts.join(" & ")}`)
      }
    } else {
      const enumUnion = parseEnumType(dto, allDtos, newlyUsed)
      emittedDtoCode.set(dtoName, `export type ${dtoName} = ${enumUnion}`)
    }
    for (const dep of [...newlyUsed].sort()) {
      if (!emittedDtoCode.has(dep)) queue.push(dep)
    }
  }

  const sortedDtoNames = [...emittedDtoCode.keys()].sort()
  const dtoSection = sortedDtoNames.map((n) => emittedDtoCode.get(n)).join("\n\n")
  const contractEntries = commandEntries
    .map((c) => `  ${JSON.stringify(c.name)}: { args: ${c.argsType}; result: ${c.resultType} }`)
    .join("\n")

  const usesChannel = commandEntries.some((c) => c.argsType.includes("Channel<") || c.resultType.includes("Channel<"))
  const coreImport = usesChannel
    ? `import { invoke, type Channel } from "@tauri-apps/api/core"`
    : `import { invoke } from "@tauri-apps/api/core"`

  const code = `// AUTO-GENERATED FILE — DO NOT EDIT MANUALLY.
// Generated by: node scripts/gen-tauri-ipc-types.mjs
// Source of truth: src-tauri/src/lib.rs (generate_handler!) + Rust #[tauri::command] / Serde DTOs.

${coreImport}

/** 已注册 Tauri IPC 命令总数（与 Rust generate_handler! 1:1 对齐）。 */
export const TAURI_IPC_COMMAND_COUNT = ${sortedRegisteredNames.length} as const

/** 已注册 Tauri IPC 命令全量白名单（字典序确定性生成）。 */
export const TAURI_IPC_COMMANDS = [
${sortedRegisteredNames.map((n) => `  ${JSON.stringify(n)},`).join("\n")}
] as const

export type TauriIpcCommandName = (typeof TAURI_IPC_COMMANDS)[number]

// ──────────────────────────────────────────────────────────────────────────
// Rust Serde DTOs (${sortedDtoNames.length} types transitively referenced by IPC commands)
// ──────────────────────────────────────────────────────────────────────────

${dtoSection || "// (No custom Rust DTOs referenced)"}

// ──────────────────────────────────────────────────────────────────────────
// Tauri IPC Command Contract Map (${sortedRegisteredNames.length} commands)
// ──────────────────────────────────────────────────────────────────────────

export interface TauriIpcCommandContracts {
${contractEntries}
}

export type TauriIpcCommandArgs<K extends TauriIpcCommandName> = TauriIpcCommandContracts[K]["args"]
export type TauriIpcCommandResult<K extends TauriIpcCommandName> = TauriIpcCommandContracts[K]["result"]

type EmptyArgsCommand = {
  [K in TauriIpcCommandName]: Record<string, never> extends TauriIpcCommandArgs<K> ? K : never
}[TauriIpcCommandName]

/** 强类型 Tauri IPC 调用入口（编译期校验命令名、入参键名与返回契约）。 */
export function invokeTyped<K extends EmptyArgsCommand>(
  cmd: K,
  args?: TauriIpcCommandArgs<K>,
): Promise<TauriIpcCommandResult<K>>
export function invokeTyped<K extends Exclude<TauriIpcCommandName, EmptyArgsCommand>>(
  cmd: K,
  args: TauriIpcCommandArgs<K>,
): Promise<TauriIpcCommandResult<K>>
export function invokeTyped<K extends TauriIpcCommandName>(
  cmd: K,
  args?: TauriIpcCommandArgs<K>,
): Promise<TauriIpcCommandResult<K>> {
  return args === undefined
    ? invoke<TauriIpcCommandResult<K>>(cmd)
    : invoke<TauriIpcCommandResult<K>>(cmd, args as Record<string, unknown>)
}
`

  return {
    code,
    commandCount: sortedRegisteredNames.length,
    dtoCount: sortedDtoNames.length,
    commands: sortedRegisteredNames,
    dtos: sortedDtoNames,
  }
}

function firstDiffOffset(a, b) {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i
  return a.length === b.length ? -1 : n
}

export function runGenTauriIpcTypes(argv = process.argv.slice(2), options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_ROOT
  let check = false
  let outPath = join(rootDir, DEFAULT_OUT_REL)

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--check") check = true
    else if (argv[i] === "--out") {
      if (i + 1 >= argv.length) throw new Error("--out requires a path argument")
      outPath = resolve(argv[++i])
    } else if (argv[i].startsWith("--")) {
      throw new Error(`unknown option: ${argv[i]}`)
    }
  }

  const result = buildTauriIpcContracts({ rootDir })

  if (check) {
    if (!existsSync(outPath)) {
      console.error(`[gen-tauri-ipc-types] CHECK FAIL: missing ${relative(rootDir, outPath).replaceAll("\\", "/")}`)
      return { exitCode: 1, ...result }
    }
    const tmpDir = mkdtempSync(join(tmpdir(), "niko-buddy-ipctypes-"))
    let fresh
    try {
      const tmpOut = join(tmpDir, "tauri-ipc-contracts.generated.ts")
      writeFileSync(tmpOut, result.code, "utf8")
      fresh = readFileSync(tmpOut)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
    const cur = readFileSync(outPath)
    const off = firstDiffOffset(cur, fresh)
    if (off >= 0) {
      console.error(`[gen-tauri-ipc-types] CHECK FAIL: byte drift at offset ${off} -- run: node scripts/gen-tauri-ipc-types.mjs`)
      return { exitCode: 1, ...result }
    }
    console.log(
      `[gen-tauri-ipc-types] CHECK PASS: ${relative(rootDir, outPath).replaceAll("\\", "/")} (${cur.length} bytes, commands=${result.commandCount}, dtos=${result.dtoCount})`,
    )
    return { exitCode: 0, ...result }
  }

  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, result.code, "utf8")
  console.log(
    `[gen-tauri-ipc-types] written ${relative(rootDir, outPath).replaceAll("\\", "/")} (${result.code.length} bytes, commands=${result.commandCount}, dtos=${result.dtoCount})`,
  )
  return { exitCode: 0, ...result }
}

const normEntry = (p) => (process.platform === "win32" ? p.toLowerCase() : p)
if (process.argv[1] && normEntry(resolve(process.argv[1])) === normEntry(fileURLToPath(import.meta.url))) {
  const res = runGenTauriIpcTypes()
  process.exitCode = res.exitCode
}
