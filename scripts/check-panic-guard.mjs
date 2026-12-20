#!/usr/bin/env node
/**
 * check-panic-guard.mjs — Rust Tauri Command Panic-Guard 全覆盖静态门禁（R5-A07）
 *
 * 纪律：
 *   1. 解析 `src-tauri/src/lib.rs` 中 `generate_handler![...]` 注册的全部命令。
 *   2. 逐个检查 `src-tauri/src` 下所有 `.rs` 中对应的 `#[tauri::command]` 函数体：
 *      - 剥离注释与字符串/原始字符串/字符字面量后再匹配，杜绝注释或字符串伪造通过。
 *      - 必须直接调用 `run_guarded(` / `run_guarded_async(` / `run_guarded_blocking(`，或调用已校验内部同样包含
 *        `run_guarded(` / `run_guarded_async(` / `run_guarded_blocking(` 的受控委托 helper。
 *      - 禁止在进入 `run_guarded[_async|_blocking](`（或受控委托 helper）之前执行 `require_unlocked`、
 *        `require_unlocked_async`、`fs_scope::` 调用或早退业务逻辑（`return` / `?` / `Err(` / `Ok(`）。
 *
 * 用法：
 *   node scripts/check-panic-guard.mjs [--json]
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const EXCLUDED_DIRS = new Set(["node_modules", ".git", "target", "dist"])

const toPosixRel = (rootDir, absPath) => relative(rootDir, absPath).split("\\").join("/")

export const DELEGATED_GUARD_HELPERS = Object.freeze({
  run_file_sync_blocking: "commands/file_sync.rs",
  available_async_with: "commands/secret_store.rs",
  do_read_file: "commands/fs.rs",
  do_preprocess_file: "commands/fs.rs",
  do_write_file: "commands/fs.rs",
  do_append_file: "commands/fs.rs",
  do_write_file_atomic: "commands/fs.rs",
  do_list_directory: "commands/fs.rs",
  do_list_directory_with_depth: "commands/fs.rs",
  do_create_directory: "commands/fs.rs",
  do_read_file_as_base64: "commands/fs.rs",
  do_file_exists: "commands/fs.rs",
  do_path_is_directory: "commands/fs.rs",
  do_get_file_modified_time: "commands/fs.rs",
  do_get_file_size: "commands/fs.rs",
  do_get_file_md5: "commands/fs.rs",
  do_get_executable_dir: "commands/fs.rs",
  do_get_resource_dir: "commands/fs.rs",
  do_write_files_atomic: "commands/fs_atomic_batch.rs",
  do_copy_file: "commands/fs_transfer.rs",
  do_copy_directory: "commands/fs_transfer.rs",
  do_delete_file: "commands/fs_transfer.rs",
  do_delete_file_if_unchanged: "commands/fs_transfer.rs",
  do_find_related_wiki_pages: "commands/fs_wiki_related.rs",
})

const RUN_GUARDED_CALL_RE = /\brun_guarded(?:_async|_blocking)?\s*\(/

export const PRE_GUARD_FORBIDDEN_RULES = Object.freeze([
  { label: "require_unlocked_async", re: /\brequire_unlocked_async\s*\(/ },
  { label: "require_unlocked", re: /\brequire_unlocked\s*\(/ },
  { label: "fs_scope::", re: /\bfs_scope\s*::/ },
  { label: "early-return(return)", re: /\breturn\b/ },
  { label: "early-return(?)", re: /\?(?!\s*Sized\b)/ },
  { label: "early-return(Err)", re: /\bErr\s*\(/ },
  { label: "early-return(Ok)", re: /\bOk\s*\(/ },
])

/**
 * 检查词法剥离后的 `#[tauri::command]` 函数体在进入 `run_guarded[_async|_blocking](`
 * 或受控委托 helper 之前是否存在未受保护的鉴权/作用域调用或早退业务逻辑。
 */
export function inspectPreGuardPrefix(sanitizedBody, entryIdx) {
  if (entryIdx <= 1) return []
  const prefix = sanitizedBody.slice(1, entryIdx)
  const hits = []
  for (const rule of PRE_GUARD_FORBIDDEN_RULES) {
    if (rule.re.test(prefix)) hits.push(rule.label)
  }
  return hits
}

/**
 * 词法级剥离 Rust 行/块注释以及字符串/原始字符串/字符字面量内容，
 * 等长保留换行符，避免字符串内的 `{}` 或 `"run_guarded("` 干扰解析。
 */
export function sanitizeRustForBodyScan(source) {
  let out = ""
  let i = 0
  const n = source.length
  while (i < n) {
    const ch = source[i]
    const next = source[i + 1]

    // 原始字符串 r"..." / r#"..."# / br#"..."#
    if (
      (ch === "r" || (ch === "b" && next === "r")) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1]))
    ) {
      let j = ch === "b" ? i + 2 : i + 1
      let hashes = 0
      while (j < n && source[j] === "#") {
        hashes += 1
        j += 1
      }
      if (source[j] === '"') {
        const closing = `"${"#".repeat(hashes)}`
        const end = source.indexOf(closing, j + 1)
        const slice = end === -1 ? source.slice(i) : source.slice(i, end + closing.length)
        out += slice.replace(/[^\n]/g, " ")
        if (end === -1) break
        i = end + closing.length
        continue
      }
    }

    // 普通字符串字面量
    if (ch === '"') {
      out += " "
      i += 1
      while (i < n) {
        const c = source[i]
        if (c === "\\" && i + 1 < n) {
          out += source[i + 1] === "\n" ? "\n" : "  "
          i += 2
          continue
        }
        out += c === "\n" ? "\n" : " "
        i += 1
        if (c === '"') break
      }
      continue
    }

    // 字符字面量（保留 Rust 生命周期 'a / 'static）
    if (ch === "'") {
      const charLit = source.slice(i).match(/^'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|.)|[^'\\\n\r])'/)
      if (charLit) {
        out += " ".repeat(charLit[0].length)
        i += charLit[0].length
        continue
      }
      out += ch
      i += 1
      continue
    }

    // 行注释
    if (ch === "/" && next === "/") {
      const end = source.indexOf("\n", i + 2)
      if (end === -1) break
      out += "\n"
      i = end + 1
      continue
    }

    // 嵌套块注释
    if (ch === "/" && next === "*") {
      let depth = 1
      i += 2
      out += "  "
      while (i < n && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1
          out += "  "
          i += 2
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1
          out += "  "
          i += 2
        } else {
          out += source[i] === "\n" ? "\n" : " "
          i += 1
        }
      }
      continue
    }

    out += ch
    i += 1
  }
  return out
}

function extractBracedBodyAfterSignature(sanitized, fnNameEndIdx) {
  let i = fnNameEndIdx
  const n = sanitized.length
  while (i < n && sanitized[i] !== "(") {
    if (sanitized[i] === ";" || sanitized[i] === "{") return null
    i += 1
  }
  if (i >= n) return null

  let paren = 0
  for (; i < n; i += 1) {
    if (sanitized[i] === "(") paren += 1
    else if (sanitized[i] === ")") {
      paren -= 1
      if (paren === 0) {
        i += 1
        break
      }
    }
  }
  if (paren !== 0) return null

  let bracket = 0
  for (; i < n; i += 1) {
    const ch = sanitized[i]
    if (ch === "(") paren += 1
    else if (ch === ")") paren -= 1
    else if (ch === "[") bracket += 1
    else if (ch === "]") bracket -= 1
    else if (ch === ";" && paren === 0 && bracket === 0) return null
    else if (ch === "{" && paren === 0 && bracket === 0) break
  }
  if (i >= n || sanitized[i] !== "{") return null

  const bodyStart = i
  let brace = 0
  for (; i < n; i += 1) {
    if (sanitized[i] === "{") brace += 1
    else if (sanitized[i] === "}") {
      brace -= 1
      if (brace === 0) {
        return sanitized.slice(bodyStart, i + 1)
      }
    }
  }
  return null
}

function lineNumberAt(text, idx) {
  let line = 1
  for (let i = 0; i < idx && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1
  }
  return line
}

function extractTauriCommandDefs(rustEntries) {
  const defs = new Map()
  for (const entry of rustEntries) {
    const sanitized = sanitizeRustForBodyScan(entry.content)
    for (const attr of sanitized.matchAll(/#\[tauri::command[^\]]*\]/g)) {
      const rest = sanitized.slice(attr.index + attr[0].length)
      const fnMatch = rest.match(
        /^((?:\s*#\[[^\]]*\])*)\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)/,
      )
      if (!fnMatch) continue
      const fnName = fnMatch[2]
      const absNameEnd = attr.index + attr[0].length + fnMatch.index + fnMatch[0].length
      const body = extractBracedBodyAfterSignature(sanitized, absNameEnd)
      if (!body) continue
      defs.set(fnName, {
        name: fnName,
        relPath: entry.relPath,
        line: lineNumberAt(sanitized, attr.index + attr[0].length + fnMatch.index),
        body,
      })
    }
  }
  return defs
}

function extractHelperBody(rustEntries, helperName, expectedSuffix) {
  const re = new RegExp(`\\bfn\\s+${helperName}\\b`)
  const candidates = rustEntries.filter((e) => !expectedSuffix || e.relPath.endsWith(expectedSuffix))
  const ordered = candidates.length > 0 ? candidates : rustEntries
  for (const entry of ordered) {
    const sanitized = sanitizeRustForBodyScan(entry.content)
    const m = sanitized.match(re)
    if (!m) continue
    const body = extractBracedBodyAfterSignature(sanitized, m.index + m[0].length)
    if (body) return { relPath: entry.relPath, body }
  }
  return null
}

/**
 * 纯校验函数：验证每个注册 Tauri 命令直接或经受验 helper 调用 `run_guarded` / `run_guarded_async`。
 */
export function validatePanicGuardCoverage({
  handlerNames = [],
  rustEntries = [],
  delegatedHelpers = DELEGATED_GUARD_HELPERS,
}) {
  const details = []
  const commandDefs = extractTauriCommandDefs(rustEntries)

  // 先验证所有声明的 delegated helper 自身确实包含 run_guarded[_async]（最多允许 2 跳委托，例如 do_list_directory -> do_list_directory_with_depth）
  const helperCache = new Map()
  const isHelperGuarded = (helperName, visited = new Set(), depth = 0) => {
    if (helperCache.has(helperName)) return helperCache.get(helperName)
    if (depth > 2 || visited.has(helperName)) return false
    const nextVisited = new Set(visited)
    nextVisited.add(helperName)
    const found = extractHelperBody(rustEntries, helperName, delegatedHelpers[helperName])
    if (!found) {
      helperCache.set(helperName, false)
      return false
    }
    const directMatch = found.body.match(RUN_GUARDED_CALL_RE)
    if (directMatch) {
      const ok = inspectPreGuardPrefix(found.body, directMatch.index).length === 0
      helperCache.set(helperName, ok)
      return ok
    }
    if (depth >= 2) {
      helperCache.set(helperName, false)
      return false
    }
    for (const nextHelper of Object.keys(delegatedHelpers)) {
      const m = found.body.match(new RegExp(`\\b${nextHelper}\\s*\\(`))
      if (!m) continue
      if (inspectPreGuardPrefix(found.body, m.index).length > 0) continue
      if (isHelperGuarded(nextHelper, nextVisited, depth + 1)) {
        helperCache.set(helperName, true)
        return true
      }
    }
    helperCache.set(helperName, false)
    return false
  }

  let directCount = 0
  let delegatedCount = 0
  let preGuardIssueCount = 0
  const helperNames = Object.keys(delegatedHelpers)

  for (const name of [...handlerNames].sort()) {
    const def = commandDefs.get(name)
    if (!def) {
      details.push(`已注册命令 \`${name}\` 未找到对应的 #[tauri::command] 函数体`)
      continue
    }
    const guardMatch = def.body.match(RUN_GUARDED_CALL_RE)
    if (guardMatch) {
      const preGuardHits = inspectPreGuardPrefix(def.body, guardMatch.index)
      if (preGuardHits.length > 0) {
        preGuardIssueCount += 1
        details.push(
          `#[tauri::command] ${name} (${def.relPath}:${def.line}) 在进入 panic_guard::run_guarded[_async|_blocking] 之前存在未受保护调用/早退：${preGuardHits.join(", ")}`,
        )
        continue
      }
      directCount += 1
      continue
    }
    let earliestHelper = null
    for (const h of helperNames) {
      const m = def.body.match(new RegExp(`\\b${h}\\s*\\(`))
      if (!m || !isHelperGuarded(h)) continue
      if (!earliestHelper || m.index < earliestHelper.index) {
        earliestHelper = { name: h, index: m.index }
      }
    }
    if (earliestHelper) {
      const preGuardHits = inspectPreGuardPrefix(def.body, earliestHelper.index)
      if (preGuardHits.length > 0) {
        preGuardIssueCount += 1
        details.push(
          `#[tauri::command] ${name} (${def.relPath}:${def.line}) 在调用受控委托 ${earliestHelper.name}() 之前存在未受保护调用/早退：${preGuardHits.join(", ")}`,
        )
        continue
      }
      delegatedCount += 1
      continue
    }
    details.push(
      `#[tauri::command] ${name} (${def.relPath}:${def.line}) 未包裹 panic_guard::run_guarded[_async|_blocking]`,
    )
  }

  return {
    ok: details.length === 0,
    summary: {
      totalRegistered: handlerNames.length,
      directGuarded: directCount,
      delegatedGuarded: delegatedCount,
      coveredTotal: directCount + delegatedCount,
      preGuardIssues: preGuardIssueCount,
      violations: details.length,
    },
    details,
  }
}

function walkRustFiles(dir, rootDir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    if (EXCLUDED_DIRS.has(entry)) continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      walkRustFiles(full, rootDir, out)
    } else if (entry.endsWith(".rs")) {
      out.push({ relPath: toPosixRel(rootDir, full), content: readFileSync(full, "utf8") })
    }
  }
  return out
}

function parseRegisteredHandlers(libSource) {
  const sanitized = sanitizeRustForBodyScan(libSource)
  const block = sanitized.match(/generate_handler!\s*\[([\s\S]*?)\]/)
  if (!block) return []
  return block[1]
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => entry.split("::").pop().trim())
    .filter(Boolean)
}

export function runPanicGuardCheck(rootDir = ROOT) {
  const rustDir = join(rootDir, "src-tauri", "src")
  const libPath = join(rustDir, "lib.rs")
  const libSource = existsSync(libPath) ? readFileSync(libPath, "utf8") : ""
  const handlerNames = parseRegisteredHandlers(libSource)
  const rustEntries = walkRustFiles(rustDir, rootDir)
  return validatePanicGuardCoverage({ handlerNames, rustEntries })
}

function main(argv = process.argv.slice(2)) {
  const jsonOut = argv.includes("--json")
  const report = runPanicGuardCheck(ROOT)
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else if (report.ok) {
    process.stdout.write(
      `PASS rust/panic-guard-coverage (${report.summary.coveredTotal}/${report.summary.totalRegistered} guarded: ${report.summary.directGuarded} direct + ${report.summary.delegatedGuarded} delegated, pre_guard_issues=${report.summary.preGuardIssues})\n`,
    )
  } else {
    process.stdout.write("FAIL rust/panic-guard-coverage\n")
    for (const line of report.details) process.stdout.write(`  - ${line}\n`)
  }
  return report.ok ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}
