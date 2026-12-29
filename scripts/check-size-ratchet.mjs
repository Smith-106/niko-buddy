#!/usr/bin/env node
/**
 * check-size-ratchet.mjs — 文件与函数体积「只降不升」棘轮门禁
 *
 * 硬阈值（生产代码，不含测试/生成物/声明文件）：
 *   - FILE_MAX_LINES = 1200
 *   - FUNCTION_MAX_LINES = 150
 *
 * 规则：
 *   1. 未超硬阈值的文件/函数一律放行；即使曾登记于基线、如今缩减到阈值以下也直接放行。
 *   2. 超过硬阈值的条目必须在 scripts/size-ratchet-baseline.json 中有历史基线记录，
 *      且实测行数 <= 基线值；新增超限或较基线增长均以非 0 退出拦截。
 *
 * 用法：
 *   node scripts/check-size-ratchet.mjs [--json]
 *   node scripts/check-size-ratchet.mjs --update-baseline
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

export const FILE_MAX_LINES = 1200
export const FUNCTION_MAX_LINES = 150
export const BASELINE_PATH = join(ROOT, "scripts", "size-ratchet-baseline.json")
export const INLINE_BASELINE_REL_PATH = "scripts/size-ratchet-inline-baseline.json"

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

export function countTextLines(text) {
  if (!text) return 0
  return text.replace(/\r?\n$/, "").split(/\r?\n/).length
}

export function isTsProductionFile(relPath) {
  const norm = relPath.split("\\").join("/")
  if (!/\.(ts|tsx)$/.test(norm)) return false
  if (/\.d\.ts$/.test(norm)) return false
  if (/\.generated\.(ts|tsx)$/.test(norm)) return false
  if (/\.(spec|test|bench)\.[cm]?[jt]sx?$/.test(norm)) return false
  if (/(?:^|\/)(?:test-helpers|__tests__)\//.test(norm)) return false
  // bump-version.mjs 要求每次发版向此文件追加历史条目（纯发布目录数据，只增不减）
  if (norm === "src/lib/changelog.ts") return false
  return true
}

export function isRustProductionFile(relPath) {
  const norm = relPath.split("\\").join("/")
  if (!norm.endsWith(".rs")) return false
  if (/(?:^|\/)tests\//.test(norm)) return false
  if (/(?:^|\/)(?:tests|[^/]+_tests?)\.rs$/.test(norm)) return false
  return true
}

/**
 * 扫描单个 TS/TSX 文件的总行数与具名函数/方法/变量赋值箭头函数行数。
 * key 不含行号：`<relPath>::<scopePath>`（同名碰撞时追加 `#2`, `#3`）。
 */
export function measureTsFile(source, relPath) {
  const fileLines = countTextLines(source)
  const scriptKind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKind)
  const functions = {}
  const keyCounts = new Map()
  const scopeStack = []

  const claimKey = (parts) => {
    const scopePath = parts.join("/")
    const base = `${relPath}::${scopePath}`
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
    if (cur && (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur))) return cur
    return null
  }

  const spanLines = (startPos, endPos) => {
    const startLine = sf.getLineAndCharacterOfPosition(startPos).line + 1
    const endLine = sf.getLineAndCharacterOfPosition(Math.max(startPos, endPos - 1)).line + 1
    return Math.max(1, endLine - startLine + 1)
  }

  const visit = (node) => {
    if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.name?.text) {
      scopeStack.push(node.name.text)
      ts.forEachChild(node, visit)
      scopeStack.pop()
      return
    }

    if (ts.isFunctionDeclaration(node) && node.body) {
      const fnName = node.name?.text ?? "default"
      scopeStack.push(fnName)
      functions[claimKey(scopeStack)] = spanLines(node.getStart(sf), node.getEnd())
      ts.forEachChild(node.body, visit)
      scopeStack.pop()
      return
    }

    if (ts.isMethodDeclaration(node) && node.body) {
      const name = node.name.getText(sf)
      scopeStack.push(name)
      functions[claimKey(scopeStack)] = spanLines(node.getStart(sf), node.getEnd())
      ts.forEachChild(node.body, visit)
      scopeStack.pop()
      return
    }

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const fnInit = unwrapFnInitializer(node.initializer)
      if (fnInit) {
        scopeStack.push(node.name.text)
        functions[claimKey(scopeStack)] = spanLines(fnInit.getStart(sf), fnInit.getEnd())
        ts.forEachChild(fnInit.body, visit)
        scopeStack.pop()
        return
      }
    }

    // #203.14: 覆盖对象字面量属性上的箭头/函数表达式方法（如 store action: `handleAcpEvent: (...) => { ... }`）
    if (ts.isPropertyAssignment(node) && node.initializer) {
      const fnInit = unwrapFnInitializer(node.initializer)
      if (fnInit) {
        const propName = node.name.getText(sf).replace(/^["']|["']$/g, "")
        scopeStack.push(propName)
        functions[claimKey(scopeStack)] = spanLines(fnInit.getStart(sf), fnInit.getEnd())
        ts.forEachChild(fnInit.body, visit)
        scopeStack.pop()
        return
      }
    }

    // #203.14: 覆盖超阈值的内联匿名回调（如 `useEffect(() => { ... })`、`create((set, get) => ({ ... }))`）
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      const lines = spanLines(node.getStart(sf), node.getEnd())
      if (lines > FUNCTION_MAX_LINES) {
        let label = "anon$callback"
        let p = node.parent
        while (
          p &&
          (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p))
        ) {
          p = p.parent
        }
        if (p && ts.isCallExpression(p)) {
          const calleeRaw = p.expression.getText(sf).replace(/\s+/g, "")
          const shortCallee = calleeRaw.split(".").pop()?.replace(/[^A-Za-z0-9_$]/g, "") || "call"
          label = `${shortCallee}$callback`
        }
        scopeStack.push(label)
        functions[claimKey(scopeStack)] = lines
        ts.forEachChild(node.body, visit)
        scopeStack.pop()
        return
      }
    }

    ts.forEachChild(node, visit)
  }

  ts.forEachChild(sf, visit)
  return { fileLines, functions }
}

/**
 * 构造等长 Rust 词法掩码：注释、字符串、原始字符串、字节串、字符字面量均替换为空格（保留 `\n`），
 * 确保字符索引与行号与源码 1:1 对齐，同时安全识别 `#[cfg(test)]` 块与函数花括号。
 */
export function buildRustLexMask(source) {
  const chars = Array.from({ length: source.length }, () => " ")
  let i = 0
  const n = source.length

  const preserveNewline = (idx, ch) => {
    chars[idx] = ch === "\n" ? "\n" : " "
  }

  while (i < n) {
    const ch = source[i]
    const next = source[i + 1]

    // 行注释 // ...
    if (ch === "/" && next === "/") {
      chars[i] = " "
      chars[i + 1] = " "
      i += 2
      while (i < n && source[i] !== "\n") {
        chars[i] = " "
        i += 1
      }
      continue
    }

    // 嵌套块注释 /* ... */
    if (ch === "/" && next === "*") {
      let depth = 1
      chars[i] = " "
      chars[i + 1] = " "
      i += 2
      while (i < n && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1
          chars[i] = " "
          chars[i + 1] = " "
          i += 2
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1
          chars[i] = " "
          chars[i + 1] = " "
          i += 2
        } else {
          preserveNewline(i, source[i])
          i += 1
        }
      }
      continue
    }

    // 原始字符串 r#"..."# / br#"..."# / cr#"..."#
    const prev = i > 0 ? source[i - 1] : ""
    const prevIsIdent = /[A-Za-z0-9_]/.test(prev)
    if (!prevIsIdent) {
      let rStart = -1
      if (ch === "r" && (next === '"' || next === "#")) {
        rStart = i + 1
      } else if ((ch === "b" || ch === "c") && next === "r" && (source[i + 2] === '"' || source[i + 2] === "#")) {
        rStart = i + 2
      }
      if (rStart !== -1) {
        let hashes = 0
        let j = rStart
        while (j < n && source[j] === "#") {
          hashes += 1
          j += 1
        }
        if (source[j] === '"') {
          j += 1
          while (j < n) {
            preserveNewline(j, source[j])
            if (source[j] === '"') {
              let k = 0
              while (k < hashes && source[j + 1 + k] === "#") k += 1
              if (k === hashes) {
                j += 1 + hashes
                break
              }
            }
            j += 1
          }
          i = j
          continue
        }
      }

      // 字节串 b"..." 或 c"..."
      if ((ch === "b" || ch === "c") && next === '"') {
        i += 2
        while (i < n) {
          preserveNewline(i, source[i])
          if (source[i] === "\\") {
            i += 2
            continue
          }
          if (source[i] === '"') {
            i += 1
            break
          }
          i += 1
        }
        continue
      }
    }

    // 普通字符串 "..."
    if (ch === '"') {
      i += 1
      while (i < n) {
        preserveNewline(i, source[i])
        if (source[i] === "\\") {
          i += 2
          continue
        }
        if (source[i] === '"') {
          i += 1
          break
        }
        i += 1
      }
      continue
    }

    // 字符字面量 `'x'` / `'\n'` / `'\u{...}'` vs 生命周期 `'a` / `'static`
    if (ch === "'" || (ch === "b" && next === "'" && !prevIsIdent)) {
      const qIdx = ch === "b" ? i + 1 : i
      let endIdx = -1
      if (source[qIdx + 1] === "\\") {
        let j = qIdx + 2
        if (j < n) j += 1
        while (j < n && j - qIdx <= 12 && source[j] !== "'" && source[j] !== "\n") j += 1
        if (source[j] === "'") endIdx = j
      } else if (qIdx + 2 < n && source[qIdx + 1] !== "'" && source[qIdx + 1] !== "\n" && source[qIdx + 2] === "'") {
        endIdx = qIdx + 2
      }
      if (endIdx !== -1) {
        i = endIdx + 1
        continue
      }
    }

    chars[i] = ch
    i += 1
  }

  return chars.join("")
}

function findMatchingDelimiter(mask, openIdx, openChar, closeChar) {
  let depth = 0
  for (let i = openIdx; i < mask.length; i += 1) {
    if (mask[i] === openChar) depth += 1
    else if (mask[i] === closeChar) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function findCfgTestSpans(mask) {
  const spans = []
  const re = /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/g
  let match
  while ((match = re.exec(mask)) !== null) {
    const start = match.index
    let cursor = start + match[0].length

    while (cursor < mask.length) {
      while (cursor < mask.length && /\s/.test(mask[cursor])) cursor += 1
      if (mask[cursor] === "#") {
        const bracketIdx = mask.indexOf("[", cursor)
        if (bracketIdx === -1) break
        const closeBracket = findMatchingDelimiter(mask, bracketIdx, "[", "]")
        if (closeBracket === -1) break
        cursor = closeBracket + 1
        continue
      }
      break
    }

    // 扫描到该测试项的块 `{ ... }` 或外部模块声明 `;`
    let end = -1
    for (let i = cursor; i < mask.length; i += 1) {
      if (mask[i] === ";") {
        end = i + 1
        break
      }
      if (mask[i] === "{") {
        const closeBrace = findMatchingDelimiter(mask, i, "{", "}")
        if (closeBrace !== -1) end = closeBrace + 1
        break
      }
    }
    if (end !== -1) {
      spans.push([start, end])
      re.lastIndex = end
    }
  }
  return spans
}

function stripCfgTestFromSource(source, mask, spans) {
  if (spans.length === 0) return { prodSource: source, prodMask: mask }
  const sourceParts = []
  const maskChars = mask.split("")
  let pos = 0
  for (const [start, end] of spans) {
    if (start > pos) sourceParts.push(source.slice(pos, start))
    for (let i = start; i < end; i += 1) {
      if (maskChars[i] !== "\n") maskChars[i] = " "
    }
    pos = end
  }
  if (pos < source.length) sourceParts.push(source.slice(pos))
  return { prodSource: sourceParts.join(""), prodMask: maskChars.join("") }
}

function buildLineStarts(text) {
  const starts = [0]
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") starts.push(i + 1)
  }
  return starts
}

function lineAtOffset(starts, offset) {
  let lo = 0
  let hi = starts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (starts[mid] <= offset) lo = mid + 1
    else hi = mid - 1
  }
  return hi + 1
}

function extractScopeBeforeBrace(headerSlice) {
  const cleaned = headerSlice.trim()
  const modMatch = cleaned.match(/(?:^|\s)mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/)
  if (modMatch) return modMatch[1]
  const traitMatch = cleaned.match(/(?:^|\s)trait\s+([A-Za-z_][A-Za-z0-9_]*)(?:<[^>]*>)?(?:\s*:[^{]*)?$/)
  if (traitMatch) return traitMatch[1]
  const implMatch = cleaned.match(/(?:^|\s)impl\b(?:<[\s\S]*>)?\s+([\s\S]*)$/)
  if (implMatch) {
    let tail = implMatch[1].replace(/\bwhere\b[\s\S]*$/, "").trim()
    while (/<[^<>]*>/.test(tail)) tail = tail.replace(/<[^<>]*>/g, "")
    const idents = tail.match(/[A-Za-z_][A-Za-z0-9_]*/g)
    if (idents && idents.length > 0) return idents[idents.length - 1]
  }
  return null
}

/**
 * 扫描单个 `.rs` 文件（剔除 `#[cfg(test)]` 块）的生产代码行数与块外 `fn` 行数。
 * key 格式：`<relPath>::<scope>::<fnName>`（模块顶层使用 `<relPath>::module::<fnName>`）。
 */
export function measureRustFile(source, relPath) {
  const rawMask = buildRustLexMask(source)
  const testSpans = findCfgTestSpans(rawMask)
  const { prodSource, prodMask } = stripCfgTestFromSource(source, rawMask, testSpans)
  const fileLines = countTextLines(prodSource)

  const starts = buildLineStarts(prodMask)
  const functions = {}
  const keyCounts = new Map()
  const claimKey = (scopeParts, fnName) => {
    const scope = scopeParts.length > 0 ? scopeParts.join("/") : "module"
    const base = `${relPath}::${scope}::${fnName}`
    const next = (keyCounts.get(base) ?? 0) + 1
    keyCounts.set(base, next)
    return next === 1 ? base : `${base}#${next}`
  }

  const fnHeaderRe =
    /\b(?:(?:pub(?:\s*\([^)]*\))?|default|const|async|unsafe|extern(?:\s*"[^"]*")?)\s+)*fn\s+([A-Za-z_][A-Za-z0-9_]*)\b/g
  const fnAtBrace = new Map()
  let fnMatch
  while ((fnMatch = fnHeaderRe.exec(prodMask)) !== null) {
    const fnStart = fnMatch.index
    const prevChar = fnStart > 0 ? prodMask[fnStart - 1] : ""
    if (prevChar === "." || prevChar === ":") continue
    const fnName = fnMatch[1]
    let cursor = fnStart + fnMatch[0].length
    let parenDepth = 0
    let angleDepth = 0
    let bodyOpen = -1

    while (cursor < prodMask.length) {
      const c = prodMask[cursor]
      if (c === "(") parenDepth += 1
      else if (c === ")" && parenDepth > 0) parenDepth -= 1
      else if (c === "<") angleDepth += 1
      else if (c === ">" && angleDepth > 0 && prodMask[cursor - 1] !== "-") angleDepth -= 1
      else if (parenDepth === 0) {
        if (c === ";") break
        if (c === "{") {
          bodyOpen = cursor
          break
        }
      }
      cursor += 1
    }

    if (bodyOpen !== -1) {
      const bodyClose = findMatchingDelimiter(prodMask, bodyOpen, "{", "}")
      if (bodyClose !== -1) {
        const startLine = lineAtOffset(starts, fnStart)
        const endLine = lineAtOffset(starts, bodyClose)
        fnAtBrace.set(bodyOpen, {
          fnName,
          lines: Math.max(1, endLine - startLine + 1),
        })
      }
    }
  }

  const scopeStack = []
  let statementStart = 0
  for (let i = 0; i < prodMask.length; i += 1) {
    const ch = prodMask[i]
    if (ch === ";" && scopeStack.every((s) => s.kind !== "fn")) {
      statementStart = i + 1
      continue
    }
    if (ch === "{") {
      const fnEntry = fnAtBrace.get(i)
      if (fnEntry) {
        const enclosing = scopeStack.map((s) => s.name).filter(Boolean)
        functions[claimKey(enclosing, fnEntry.fnName)] = fnEntry.lines
        scopeStack.push({ kind: "fn", name: fnEntry.fnName })
      } else {
        const containerName = extractScopeBeforeBrace(prodMask.slice(statementStart, i))
        scopeStack.push({ kind: containerName ? "scope" : "block", name: containerName })
      }
      statementStart = i + 1
      continue
    }
    if (ch === "}") {
      if (scopeStack.length > 0) scopeStack.pop()
      statementStart = i + 1
    }
  }

  return { fileLines, functions }
}

/** 扫描指定仓库根目录的全部 TS/TSX 与 Rust 生产源码。 */
export function collectRepoMeasurements(rootDir = ROOT) {
  const files = {}
  const functions = {}

  const tsDir = join(rootDir, "src")
  const tsPaths = walkFiles(tsDir, (abs) => isTsProductionFile(toPosixRel(rootDir, abs))).sort()
  for (const abs of tsPaths) {
    const relPath = toPosixRel(rootDir, abs)
    const { fileLines, functions: fns } = measureTsFile(readFileSync(abs, "utf8"), relPath)
    files[relPath] = fileLines
    Object.assign(functions, fns)
  }

  const rustDir = join(rootDir, "src-tauri", "src")
  const rustPaths = walkFiles(rustDir, (abs) => isRustProductionFile(toPosixRel(rootDir, abs))).sort()
  for (const abs of rustPaths) {
    const relPath = toPosixRel(rootDir, abs)
    const { fileLines, functions: fns } = measureRustFile(readFileSync(abs, "utf8"), relPath)
    files[relPath] = fileLines
    Object.assign(functions, fns)
  }

  return { files, functions }
}

function sortObjectKeys(obj) {
  const out = {}
  for (const key of Object.keys(obj).sort()) out[key] = obj[key]
  return out
}

export function buildBaselineFromMeasurements(
  measured,
  limits = { fileMaxLines: FILE_MAX_LINES, functionMaxLines: FUNCTION_MAX_LINES },
) {
  const overFiles = {}
  for (const [key, lines] of Object.entries(measured.files ?? {})) {
    if (lines > limits.fileMaxLines) overFiles[key] = lines
  }
  const overFunctions = {}
  for (const [key, lines] of Object.entries(measured.functions ?? {})) {
    if (lines > limits.functionMaxLines) overFunctions[key] = lines
  }
  return {
    version: 1,
    limits: {
      fileMaxLines: limits.fileMaxLines,
      functionMaxLines: limits.functionMaxLines,
    },
    files: sortObjectKeys(overFiles),
    functions: sortObjectKeys(overFunctions),
  }
}

/** 纯校验：检查所有超硬阈值的条目是否已登记且只降不升；对 shrink-only 内联基线同时拦截陈旧条目。 */
export function validateSizeRatchet(
  measured,
  baseline,
  limits = { fileMaxLines: FILE_MAX_LINES, functionMaxLines: FUNCTION_MAX_LINES },
  inlineBaseline = null,
) {
  const details = []
  const baseFiles = baseline?.files && typeof baseline.files === "object" ? baseline.files : {}
  const baseFunctions = baseline?.functions && typeof baseline.functions === "object" ? baseline.functions : {}
  const inlineFunctions =
    inlineBaseline?.functions && typeof inlineBaseline.functions === "object" ? inlineBaseline.functions : {}

  for (const [key, actual] of Object.entries(measured?.files ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (actual <= limits.fileMaxLines) continue
    const baseVal = baseFiles[key]
    if (typeof baseVal !== "number") {
      details.push(`新增超限文件: ${key} = ${actual} 行 > 上限 ${limits.fileMaxLines} 行（未登记于基线）`)
    } else if (actual > baseVal) {
      details.push(`文件体积棘轮回涨: ${key} = ${actual} 行 > 基线 ${baseVal} 行（只降不升）`)
    }
  }

  for (const [key, actual] of Object.entries(measured?.functions ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (actual <= limits.functionMaxLines) continue
    const baseVal = typeof baseFunctions[key] === "number" ? baseFunctions[key] : inlineFunctions[key]
    if (typeof baseVal !== "number") {
      details.push(`新增超限函数: ${key} = ${actual} 行 > 上限 ${limits.functionMaxLines} 行（未登记于基线）`)
    } else if (actual > baseVal) {
      details.push(`函数体积棘轮回涨: ${key} = ${actual} 行 > 基线 ${baseVal} 行（只降不升）`)
    }
  }

  // RP-3.5 shrink-only 内联回调/对象方法基线：已修复降至阈值以下或已删除的陈旧条目必须同步清理
  for (const [key, baseVal] of Object.entries(inlineFunctions).sort(([a], [b]) => a.localeCompare(b))) {
    const actual = measured?.functions?.[key]
    if (typeof actual !== "number" || actual <= limits.functionMaxLines) {
      details.push(
        `内联体积基线存在陈旧条目（已修复请移除）: ${key} (基线 ${baseVal} 行, 当前 ${actual ?? 0} 行 <= ${limits.functionMaxLines})`,
      )
    }
  }

  return {
    ok: details.length === 0,
    violations: details,
    details,
    summary: {
      scannedFiles: Object.keys(measured?.files ?? {}).length,
      scannedFunctions: Object.keys(measured?.functions ?? {}).length,
      baselineFiles: Object.keys(baseFiles).length,
      baselineFunctions: Object.keys(baseFunctions).length + Object.keys(inlineFunctions).length,
    },
  }
}

export function runSizeRatchetCheck(rootDir = ROOT, baselinePath = join(rootDir, "scripts", "size-ratchet-baseline.json")) {
  if (!existsSync(baselinePath)) {
    const missingMsg = `缺少体积棘轮基线文件: ${toPosixRel(rootDir, baselinePath)}`
    return {
      ok: false,
      violations: [missingMsg],
      details: [missingMsg],
      summary: { scannedFiles: 0, scannedFunctions: 0, baselineFiles: 0, baselineFunctions: 0 },
    }
  }
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"))
  const inlineBaselinePath = join(dirname(baselinePath), "size-ratchet-inline-baseline.json")
  const inlineBaseline = existsSync(inlineBaselinePath)
    ? JSON.parse(readFileSync(inlineBaselinePath, "utf8"))
    : null
  const measured = collectRepoMeasurements(rootDir)
  return validateSizeRatchet(measured, baseline, undefined, inlineBaseline)
}

export function main(argv = process.argv.slice(2)) {
  if (argv.includes("--update-baseline")) {
    const measured = collectRepoMeasurements(ROOT)
    if (existsSync(BASELINE_PATH) && !argv.includes("--force-init")) {
      const existing = JSON.parse(readFileSync(BASELINE_PATH, "utf8"))
      const check = validateSizeRatchet(measured, existing)
      if (!check.ok) {
        for (const line of check.details) console.error(`[size-ratchet] FAIL (refusing baseline regression): ${line}`)
        return 1
      }
    }
    const baseline = buildBaselineFromMeasurements(measured)
    mkdirSync(dirname(BASELINE_PATH), { recursive: true })
    writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`, "utf8")
    console.log(
      `[size-ratchet] baseline updated: files=${Object.keys(baseline.files).length} (>${FILE_MAX_LINES}L), functions=${Object.keys(baseline.functions).length} (>${FUNCTION_MAX_LINES}L)`,
    )
    return 0
  }

  const jsonOut = argv.includes("--json")
  const report = runSizeRatchetCheck(ROOT, BASELINE_PATH)
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else if (report.ok) {
    console.log(
      `[size-ratchet] PASS: ${report.summary.scannedFiles} files / ${report.summary.scannedFunctions} functions checked (baseline ${report.summary.baselineFiles} files, ${report.summary.baselineFunctions} functions)`,
    )
  } else {
    for (const line of report.details) console.error(`[size-ratchet] FAIL: ${line}`)
  }
  return report.ok ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}
