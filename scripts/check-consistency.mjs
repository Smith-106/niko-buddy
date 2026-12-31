#!/usr/bin/env node
/**
 * check-consistency.mjs — 前后端一致性的机械门禁
 *
 * 覆盖三层一致性（真源 = 代码，不依赖注释与文档声明）：
 *
 *   内容一致性  IPC 参数名 ⊆ Rust 签名（含必填形参漏传拦截）；i18n zh/en 键集等价；版本单一真源
 *   架构一致性  invoke ↔ `#[tauri::command]` ↔ `generate_handler!` 三方闭合；
 *               capabilities 覆盖所用插件；生成物 atlas 内部自洽
 *   功能一致性  事件 topic 有 Rust 发射方；视图 union ↔ 渲染/计划态闭合
 *
 * 纪律：只读源码 + 只读生成物；确定性输出（路径排序）；无网络；无副作用。
 * 失败即以非 0 退出并逐条列出反例，禁止 warn-only 通过。
 *
 * 用法：node scripts/check-consistency.mjs [--json]
 */
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs"
import { join, dirname, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { runSizeRatchetCheck } from "./check-size-ratchet.mjs"
import { runComplexityRatchetCheck } from "./check-complexity-ratchet.mjs"
import { runV8IgnoreRatchetCheck } from "./check-v8-ignore-ratchet.mjs"
import { runUxGuardsCheck } from "./check-ux-guards.mjs"
import { runPanicGuardCheck } from "./check-panic-guard.mjs"
import { runStreamChatFacadeCheck } from "./check-stream-chat-facade.mjs"
import { runSilentCatchCheck } from "./check-silent-catch.mjs"
import { runGhostDepsCheck } from "./check-ghost-deps.mjs"
import { runUxIdleMountGuardCheck } from "./check-ux-idle-mount-guard.mjs"
import { runLicenseHeadersCheck } from "./check-license-headers.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const SRC = join(ROOT, "src")
const RUST = join(ROOT, "src-tauri", "src")

function walk(dir, filter, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git" || entry === "target" || entry === "dist") continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, filter, out)
    else if (filter(entry)) out.push(full)
  }
  return out
}

const rel = (p) => relative(ROOT, p).split("\\").join("/")
export const isSpec = (p) => /\.spec\.[cm]?[jt]sx?$/.test(p) || /\.test\.[cm]?[jt]sx?$/.test(p)
export const isTestOrHelper = (p) => {
  const normalized = String(p).split("\\").join("/")
  return (
    isSpec(normalized) ||
    /\.bench\.[cm]?[jt]sx?$/.test(normalized) ||
    /_tests\.rs$/.test(normalized) ||
    /(?:^|\/)(?:test-helpers|__tests__)\//.test(normalized)
  )
}
const snakeToCamel = (name) => name.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase())

function expectedJsParamName(rustParam, renameAll = "camelCase") {
  if (renameAll === "snake_case") return rustParam
  return snakeToCamel(rustParam)
}

/**
 * 动态实参 `invoke("cmd", payloadVar)` 受控白名单棘轮（只减不增，#203.6）：
 * 新增动态实参调用点会直接触发门禁失败，防止绕过静态形参校验。
 */
export const DYNAMIC_IPC_ARGS_ALLOWLIST = new Set([
  "src/commands/mcp-server.ts::mcp_server_write_antigravity_config",
  "src/commands/mcp-server.ts::mcp_server_write_project_antigravity_config",
  "src/lib/antigravity-acp-allround-client.ts::antigravity_acp_fork_session",
  "src/lib/antigravity-acp-client.ts::antigravity_acp_cancel",
  "src/lib/antigravity-acp-client.ts::antigravity_acp_connect",
  "src/lib/antigravity-acp-client.ts::antigravity_acp_load_session",
  "src/lib/antigravity-acp-client.ts::antigravity_acp_new_session",
  "src/lib/antigravity-acp-client.ts::antigravity_acp_prompt",
  "src/lib/antigravity-acp-client.ts::antigravity_acp_respond_permission",
  "src/lib/antigravity-acp-client.ts::antigravity_acp_set_config_option",
  "src/lib/app-lock/lock-client.ts::app_lock_set_passphrase",
  "src/lib/claude-cli-transport.ts::claude_cli_spawn",
  "src/lib/codex-cli-transport.ts::codex_cli_spawn",
  "src/lib/mcp/remote-transport.ts::mcp_remote_close",
  "src/lib/mcp/remote-transport.ts::mcp_remote_connect",
  "src/lib/mcp/remote-transport.ts::mcp_transport_set_mode",
  "src/lib/novel/canon/canon-graph-client.ts::canon_search",
  "src/lib/novel/skills/skill-bundle-client.ts::skill_bundle_list_trusted_publishers",
  "src/lib/novel/skills/skill-bundle-client.ts::skill_bundle_verify",
])

const INJECTED_TYPES = [/AppHandle/, /State\s*</, /^Window/, /^Webview/, /CommandScope/, /Manager\s*</]

// ── 词法辅助（Rust / JS-TS 注释剥离与括号配平）────────────────────────────

/**
 * 字符级剥离 Rust 行注释与嵌套块注释，
 * 保留普通字符串、原始字符串 `r#"..."#` 与字符字面量 `'x'`（不把生命周期 `'a` 误判为字符串）。
 */
export function stripRustComments(source) {
  let out = ""
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    // 原始字符串 r"..." / r#"..."# / br#"..."#
    if (
      (ch === "r" || (ch === "b" && next === "r")) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1]))
    ) {
      let j = ch === "b" ? i + 2 : i + 1
      let hashes = 0
      while (j < source.length && source[j] === "#") {
        hashes += 1
        j += 1
      }
      if (source[j] === '"') {
        const closing = `"${"#".repeat(hashes)}`
        const end = source.indexOf(closing, j + 1)
        if (end === -1) {
          out += source.slice(i)
          break
        }
        out += source.slice(i, end + closing.length)
        i = end + closing.length
        continue
      }
    }
    if (ch === '"') {
      out += ch
      i += 1
      while (i < source.length) {
        const c = source[i]
        out += c
        if (c === "\\" && i + 1 < source.length) {
          out += source[i + 1]
          i += 2
          continue
        }
        i += 1
        if (c === '"') break
      }
      continue
    }
    if (ch === "'") {
      const charLit = source.slice(i).match(/^'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|.)|[^'\\\n\r])'/)
      if (charLit) {
        out += charLit[0]
        i += charLit[0].length
        continue
      }
      out += ch
      i += 1
      continue
    }
    if (ch === "/" && next === "/") {
      const end = source.indexOf("\n", i + 2)
      if (end === -1) break
      out += "\n"
      i = end + 1
      continue
    }
    if (ch === "/" && next === "*") {
      let depth = 1
      i += 2
      out += " "
      while (i < source.length && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1
          i += 2
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1
          i += 2
        } else {
          if (source[i] === "\n") out += "\n"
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

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "in",
  "of",
  "new",
  "delete",
  "await",
  "yield",
  "else",
  "do",
])

function canStartRegex(prevChar, prevWord) {
  if (!prevChar) return true
  if ("([,{;:!=&|?+-*%^~".includes(prevChar)) return true
  if (prevWord && REGEX_PREV_KEYWORDS.has(prevWord)) return true
  return false
}

function skipRegexLiteral(source, start) {
  let i = start + 1
  let inClass = false
  while (i < source.length) {
    const ch = source[i]
    if (ch === "\n" || ch === "\r") return -1
    if (ch === "\\") {
      i += 2
      continue
    }
    if (ch === "[") {
      inClass = true
      i += 1
      continue
    }
    if (ch === "]") {
      inClass = false
      i += 1
      continue
    }
    if (ch === "/" && !inClass) {
      i += 1
      while (i < source.length && /[a-z]/i.test(source[i])) i += 1
      return i
    }
    i += 1
  }
  return -1
}

/**
 * 去掉 JS/TS 注释。必须字符级走一遍并跟踪引号/模板/正则状态：
 * - `"foo // bar"` 里的 `//` 不是注释；
 * - 单/双引号在未转义换行处复位，防止 TSX 文本中的英文撇号（如 `It's`）吞噬后续代码；
 * - 模板字符串支持 `${...}` 嵌套表达式内的注释剥离。
 */
export function stripComments(source) {
  let out = ""
  let i = 0
  let prevChar = ""
  let prevWord = ""
  const templateBraceStack = []

  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]

    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2)
      const slice = end === -1 ? source.slice(i + 2) : source.slice(i + 2, end)
      out += slice.includes("\n") ? slice.replace(/[^\n]/g, "") : " "
      i = end === -1 ? source.length : end + 2
      continue
    }
    if (ch === "/" && next === "/") {
      const end = source.indexOf("\n", i + 2)
      if (end === -1) break
      out += "\n"
      i = end + 1
      continue
    }
    if (ch === "/" && next !== "/" && next !== "*" && canStartRegex(prevChar, prevWord)) {
      const end = skipRegexLiteral(source, i)
      if (end > 0) {
        out += source.slice(i, end)
        prevChar = "/"
        prevWord = ""
        i = end
        continue
      }
    }
    if (ch === '"' || ch === "'") {
      const q = ch
      out += ch
      i += 1
      while (i < source.length) {
        const c = source[i]
        out += c
        if (c === "\\" && i + 1 < source.length) {
          out += source[i + 1]
          i += 2
          continue
        }
        i += 1
        if (c === q || c === "\n") break
      }
      prevChar = q
      prevWord = ""
      continue
    }
    if (ch === "`") {
      out += ch
      i += 1
      while (i < source.length) {
        const c = source[i]
        if (c === "\\" && i + 1 < source.length) {
          out += c + source[i + 1]
          i += 2
          continue
        }
        if (c === "$" && source[i + 1] === "{") {
          out += "${"
          i += 2
          templateBraceStack.push(0)
          prevChar = "{"
          prevWord = ""
          break
        }
        out += c
        i += 1
        if (c === "`") {
          prevChar = "`"
          prevWord = ""
          break
        }
      }
      continue
    }
    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1] += 1
      } else if (ch === "}") {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop()
          out += ch
          i += 1
          // 回到外层模板字符串正文
          while (i < source.length) {
            const c = source[i]
            if (c === "\\" && i + 1 < source.length) {
              out += c + source[i + 1]
              i += 2
              continue
            }
            if (c === "$" && source[i + 1] === "{") {
              out += "${"
              i += 2
              templateBraceStack.push(0)
              prevChar = "{"
              prevWord = ""
              break
            }
            out += c
            i += 1
            if (c === "`") {
              prevChar = "`"
              prevWord = ""
              break
            }
          }
          continue
        }
        templateBraceStack[templateBraceStack.length - 1] -= 1
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1
      while (end < source.length && /[A-Za-z0-9_$]/.test(source[end])) end += 1
      const word = source.slice(i, end)
      out += word
      prevWord = word
      prevChar = word[word.length - 1]
      i = end
      continue
    }
    out += ch
    if (!/\s/.test(ch)) {
      prevChar = ch
      prevWord = ""
    }
    i += 1
  }
  return out
}

function skipWsAndComments(source, index) {
  let i = index
  while (i < source.length) {
    if (/\s/.test(source[i])) {
      i += 1
      continue
    }
    if (source[i] === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i + 2)
      i = end === -1 ? source.length : end + 1
      continue
    }
    if (source[i] === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2)
      i = end === -1 ? source.length : end + 2
      continue
    }
    break
  }
  return i
}

/** 跳过字符串字面量，返回闭合引号后的下标。 */
function skipQuotedString(source, start) {
  const quote = source[start]
  let i = start + 1
  while (i < source.length) {
    const ch = source[i]
    if (ch === "\\" && i + 1 < source.length) {
      i += 2
      continue
    }
    if (ch === quote) return i + 1
    if ((quote === "'" || quote === '"') && ch === "\n") return i + 1
    i += 1
  }
  return source.length
}

/** 跳过模板字面量（支持 `${...}` 嵌套），返回闭合反引号后的下标。 */
function skipTemplateLiteral(source, start) {
  let i = start + 1
  while (i < source.length) {
    const ch = source[i]
    if (ch === "\\" && i + 1 < source.length) {
      i += 2
      continue
    }
    if (ch === "`") return i + 1
    if (ch === "$" && source[i + 1] === "{") {
      const close = findMatchingClose(source, i + 1, "{", "}")
      if (close < 0) return source.length
      i = close + 1
      continue
    }
    i += 1
  }
  return source.length
}

/**
 * 字符级尖括号配平：跨越任意嵌套泛型（如 `Record<string, Array<Foo>>`、
 * `Map<string, (x: number) => Promise<void>>`），跳过 `=>` 箭头与注释/字符串。
 * 返回闭合 `>` 之后的下标；若无法配平则返回 -1。
 */
function skipBalancedAngleBrackets(source, openIndex) {
  if (source[openIndex] !== "<") return -1
  let depth = 1
  let braceDepth = 0
  let i = openIndex + 1
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === "/" && next === "/") {
      const end = source.indexOf("\n", i + 2)
      i = end === -1 ? source.length : end + 1
      continue
    }
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2)
      i = end === -1 ? source.length : end + 2
      continue
    }
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(source, i)
      continue
    }
    if (ch === "`") {
      i = skipTemplateLiteral(source, i)
      continue
    }
    // 函数类型箭头 `=>` 中的 `>` 不是泛型闭合
    if (ch === "=" && next === ">") {
      i += 2
      continue
    }
    if (ch === "{") {
      braceDepth += 1
      i += 1
      continue
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1)
      i += 1
      continue
    }
    if (ch === ";" && braceDepth === 0) return -1
    if (ch === "<") {
      depth += 1
      i += 1
      continue
    }
    if (ch === ">") {
      depth -= 1
      if (depth === 0) return i + 1
      i += 1
      continue
    }
    i += 1
  }
  return -1
}

/** 查找与 `openIndex` 处开括号配对的闭括号下标（跳过注释、字符串、模板与正则）。 */
function findMatchingClose(source, openIndex, openCh, closeCh) {
  if (source[openIndex] !== openCh) return -1
  let depth = 0
  let i = openIndex
  let prevChar = ""
  let prevWord = ""
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === "/" && next === "/") {
      const end = source.indexOf("\n", i + 2)
      i = end === -1 ? source.length : end + 1
      continue
    }
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2)
      i = end === -1 ? source.length : end + 2
      continue
    }
    if (ch === "/" && next !== "/" && next !== "*" && canStartRegex(prevChar, prevWord)) {
      const end = skipRegexLiteral(source, i)
      if (end > 0) {
        prevChar = "/"
        prevWord = ""
        i = end
        continue
      }
    }
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(source, i)
      prevChar = ch
      prevWord = ""
      continue
    }
    if (ch === "`") {
      i = skipTemplateLiteral(source, i)
      prevChar = "`"
      prevWord = ""
      continue
    }
    if (ch === openCh) {
      depth += 1
      prevChar = ch
      prevWord = ""
      i += 1
      continue
    }
    if (ch === closeCh) {
      depth -= 1
      if (depth === 0) return i
      prevChar = ch
      prevWord = ""
      i += 1
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1
      while (end < source.length && /[A-Za-z0-9_$]/.test(source[end])) end += 1
      prevWord = source.slice(i, end)
      prevChar = prevWord[prevWord.length - 1]
      i = end
      continue
    }
    if (!/\s/.test(ch)) {
      prevChar = ch
      prevWord = ""
    }
    i += 1
  }
  return -1
}

/** 按顶层逗号切分表达式/对象体（跳过注释、字符串、模板、正则与嵌套 `()[]{}`）。 */
function splitTopLevelCommas(body) {
  const parts = []
  let depthParen = 0
  let depthBracket = 0
  let depthBrace = 0
  let start = 0
  let i = 0
  let prevChar = ""
  let prevWord = ""
  while (i < body.length) {
    const ch = body[i]
    const next = body[i + 1]
    if (ch === "/" && next === "/") {
      const end = body.indexOf("\n", i + 2)
      i = end === -1 ? body.length : end + 1
      continue
    }
    if (ch === "/" && next === "*") {
      const end = body.indexOf("*/", i + 2)
      i = end === -1 ? body.length : end + 2
      continue
    }
    if (ch === "/" && next !== "/" && next !== "*" && canStartRegex(prevChar, prevWord)) {
      const end = skipRegexLiteral(body, i)
      if (end > 0) {
        prevChar = "/"
        prevWord = ""
        i = end
        continue
      }
    }
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(body, i)
      prevChar = ch
      prevWord = ""
      continue
    }
    if (ch === "`") {
      i = skipTemplateLiteral(body, i)
      prevChar = "`"
      prevWord = ""
      continue
    }
    if (ch === "(") depthParen += 1
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1)
    else if (ch === "[") depthBracket += 1
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1)
    else if (ch === "{") depthBrace += 1
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1)
    else if (ch === "," && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      parts.push(body.slice(start, i))
      start = i + 1
      prevChar = ","
      prevWord = ""
      i += 1
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1
      while (end < body.length && /[A-Za-z0-9_$]/.test(body[end])) end += 1
      prevWord = body.slice(i, end)
      prevChar = prevWord[prevWord.length - 1]
      i = end
      continue
    }
    if (!/\s/.test(ch)) {
      prevChar = ch
      prevWord = ""
    }
    i += 1
  }
  parts.push(body.slice(start))
  return parts
}

/** 剥离表达式最外层配平圆括号。 */
function unwrapOuterParens(expr) {
  let cur = expr.trim()
  while (cur.startsWith("(") && cur.endsWith(")")) {
    const close = findMatchingClose(cur, 0, "(", ")")
    if (close === cur.length - 1) {
      cur = cur.slice(1, -1).trim()
    } else {
      break
    }
  }
  return cur
}

/** 解析三元表达式顶层 `?` 与配对 `:` 的位置；非三元返回 null。 */
function splitTopLevelConditional(expr) {
  let depthParen = 0
  let depthBracket = 0
  let depthBrace = 0
  let qPos = -1
  let nestedTernary = 0
  let i = 0
  while (i < expr.length) {
    const ch = expr[i]
    const next = expr[i + 1]
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(expr, i)
      continue
    }
    if (ch === "`") {
      i = skipTemplateLiteral(expr, i)
      continue
    }
    if (ch === "(") depthParen += 1
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1)
    else if (ch === "[") depthBracket += 1
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1)
    else if (ch === "{") depthBrace += 1
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1)
    else if (depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      // 跳过可选链 `?.` 与空值合并 `??`
      if (ch === "?" && next !== "." && next !== "?" && expr[i - 1] !== "?") {
        if (qPos === -1) qPos = i
        else nestedTernary += 1
      } else if (ch === ":" && qPos !== -1) {
        if (nestedTernary === 0) {
          return {
            whenTrue: expr.slice(qPos + 1, i).trim(),
            whenFalse: expr.slice(i + 1).trim(),
          }
        }
        nestedTernary -= 1
      }
    }
    i += 1
  }
  return null
}

/**
 * 从第 1 实参提取静态命令名字面量：
 * - 直接字符串字面量（含无插值模板）→ `[name]`；
 * - 若 `allowConditional` 为真，支持条件表达式 `cond ? "cmd_a" : "cmd_b"` 两分支；
 * - 其余（变量/定义形参/动态拼接）→ `[]`。
 */
function extractCommandLiterals(rawExpr, { allowConditional = true } = {}) {
  const clean = stripComments(rawExpr).trim()
  if (!clean) return []
  const unwrapped = allowConditional ? unwrapOuterParens(clean) : clean
  const literal = unwrapped.match(/^(["'`])([A-Za-z0-9_]+)\1$/)
  if (literal) return [literal[2]]
  if (!allowConditional) return []
  const cond = splitTopLevelConditional(unwrapped)
  if (!cond) return []
  const left = extractCommandLiterals(cond.whenTrue, { allowConditional: true })
  const right = extractCommandLiterals(cond.whenFalse, { allowConditional: true })
  if (left.length === 0 || right.length === 0) return []
  return [...left, ...right]
}

function aliasesForFile(fileRel) {
  const normalized = String(fileRel).split("\\").join("/")
  if (normalized === "src/commands/fs.ts") return ["invokeFs"]
  if (normalized === "src/lib/novel/canon/canon-graph-client.ts") return ["invokeCanon"]
  return []
}

// ── 源码解析（可导入纯函数）────────────────────────────────────────────────

/** 解析单个 Rust 文件中的所有 `#[tauri::command]` 签名（含 `rename_all` 属性）。 */
export function parseCommandSignaturesFromSource(code, fileRel = "<memory>") {
  const commands = new Map()
  for (const attr of code.matchAll(/#\[tauri::command([^\]]*)\]/g)) {
    const renameAllMatch = attr[1].match(/rename_all\s*=\s*"([^"]+)"/)
    const renameAll = renameAllMatch ? renameAllMatch[1] : "camelCase"
    const rest = code.slice(attr.index + attr[0].length)
    const fn = rest.match(/^((?:\s*(?:\/\/[^\n]*|\/\/![^\n]*|#\[[^\]]*\])\r?\n|\s)*)\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*(?:<[^>]*>)?\s*\(/)
    if (!fn) continue
    const open = fn[0].length - 1 + fn.index
    let depth = 0
    let close = -1
    for (let i = open; i < rest.length; i += 1) {
      const ch = rest[i]
      if (ch === "(") depth += 1
      else if (ch === ")") {
        depth -= 1
        if (depth === 0) {
          close = i
          break
        }
      }
    }
    if (close < 0) continue
    const raw = rest.slice(open + 1, close)
    const parts = []
    let d = 0
    let cur = ""
    for (const ch of raw) {
      if ("([{<".includes(ch)) d += 1
      if (")]}".includes(ch) || ch === ">") d -= 1
      if (ch === "," && d === 0) {
        parts.push(cur)
        cur = ""
      } else {
        cur += ch
      }
    }
    parts.push(cur)
    const params = []
    const requiredParams = []
    for (const part of parts) {
      const t = part.trim()
      const m = t.match(/^(?:mut\s+)?(\w+)\s*:\s*([\s\S]+)$/)
      if (!m) continue
      const type = m[2].trim()
      if (INJECTED_TYPES.some((re) => re.test(type))) continue
      params.push(m[1])
      // Tauri deserializes omitted Option arguments as None.
      if (!/^(?:(?:::)?(?:std|core)::option::)?Option\s*</.test(type)) requiredParams.push(m[1])
    }
    commands.set(fn[2], { params, requiredParams, renameAll, file: fileRel })
  }
  return commands
}

function parseCommandSignatures(rustFiles) {
  const commands = new Map()
  for (const file of rustFiles) {
    const code = readFileSync(file, "utf8")
    for (const [name, sig] of parseCommandSignaturesFromSource(code, rel(file))) {
      commands.set(name, sig)
    }
  }
  return commands
}

/** 从 `lib.rs` 源码提取 `generate_handler![...]` 注册命令名（先剥离行/块注释）。 */
export function parseHandlerRegistrationsFromSource(libSource) {
  const stripped = stripRustComments(libSource)
  const block = stripped.match(/generate_handler!\s*\[([\s\S]*?)\]/)
  if (!block) return null
  return block[1]
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => entry.split("::").pop().trim())
    .filter(Boolean)
}

function parseHandlerRegistrations() {
  const lib = readFileSync(join(RUST, "lib.rs"), "utf8")
  return parseHandlerRegistrationsFromSource(lib)
}

/**
 * 字符级解析单个 TS/TSX 文件中的所有 IPC 调用点：
 * - 跳过注释、字符串/模板字面量、正则字面量；
 * - 识别 `invoke` 以及受控文件白名单别名（`src/commands/fs.ts` 的 `invokeFs`、
 *   `src/lib/novel/canon/canon-graph-client.ts` 的 `invokeCanon`）；
 * - 支持任意嵌套泛型参数（含 `=>` 箭头函数类型）；
 * - 精确标注第 2 实参形态：`argsKind: "none" | "object" | "dynamic"`。
 */
export function parseTsInvocationsFromSource(code, fileRel = "<memory>", options = {}) {
  const allowedCallees = new Set(["invoke", "invokeTyped", ...(options.aliases ?? aliasesForFile(fileRel))])
  const sites = []
  let i = 0
  let prevChar = ""
  let prevWord = ""
  const templateBraceStack = []

  while (i < code.length) {
    const ch = code[i]
    const next = code[i + 1]

    if (ch === "/" && next === "/") {
      const end = code.indexOf("\n", i + 2)
      i = end === -1 ? code.length : end + 1
      continue
    }
    if (ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2)
      i = end === -1 ? code.length : end + 2
      continue
    }
    if (ch === "/" && next !== "/" && next !== "*" && canStartRegex(prevChar, prevWord)) {
      const end = skipRegexLiteral(code, i)
      if (end > 0) {
        prevChar = "/"
        prevWord = ""
        i = end
        continue
      }
    }
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(code, i)
      prevChar = ch
      prevWord = ""
      continue
    }
    if (ch === "`") {
      i += 1
      while (i < code.length) {
        const c = code[i]
        if (c === "\\" && i + 1 < code.length) {
          i += 2
          continue
        }
        if (c === "$" && code[i + 1] === "{") {
          i += 2
          templateBraceStack.push(0)
          prevChar = "{"
          prevWord = ""
          break
        }
        i += 1
        if (c === "`") {
          prevChar = "`"
          prevWord = ""
          break
        }
      }
      continue
    }
    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1] += 1
      } else if (ch === "}") {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop()
          i += 1
          while (i < code.length) {
            const c = code[i]
            if (c === "\\" && i + 1 < code.length) {
              i += 2
              continue
            }
            if (c === "$" && code[i + 1] === "{") {
              i += 2
              templateBraceStack.push(0)
              prevChar = "{"
              prevWord = ""
              break
            }
            i += 1
            if (c === "`") {
              prevChar = "`"
              prevWord = ""
              break
            }
          }
          continue
        }
        templateBraceStack[templateBraceStack.length - 1] -= 1
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1
      while (end < code.length && /[A-Za-z0-9_$]/.test(code[end])) end += 1
      const ident = code.slice(i, end)

      if (allowedCallees.has(ident) && prevChar !== "." && prevWord !== "function") {
        let pos = skipWsAndComments(code, end)
        let ok = true
        if (code[pos] === "<") {
          const afterGeneric = skipBalancedAngleBrackets(code, pos)
          if (afterGeneric < 0) ok = false
          else pos = skipWsAndComments(code, afterGeneric)
        }
        if (ok && code[pos] === "(") {
          const closeParen = findMatchingClose(code, pos, "(", ")")
          if (closeParen > pos) {
            const argList = code.slice(pos + 1, closeParen)
            const rawArgs = splitTopLevelCommas(argList)
            const arg0 = rawArgs[0] ?? ""
            const isAlias = ident !== "invoke"
            // invokeFs / invokeCanon 强制要求首个非空白字符为引号字面量，跳过 wrapper 定义与动态透传
            const cmdNames = extractCommandLiterals(arg0, { allowConditional: !isAlias })
            if (cmdNames.length > 0) {
              const rawArg1 = rawArgs[1] === undefined ? "" : stripComments(rawArgs[1]).trim()
              let argsKind = "none"
              let keys = []
              let spread = false
              if (rawArg1 && rawArg1 !== "undefined") {
                if (rawArg1.startsWith("{") && findMatchingClose(rawArg1, 0, "{", "}") === rawArg1.length - 1) {
                  argsKind = "object"
                  const objBody = rawArg1.slice(1, -1)
                  for (const chunk of splitTopLevelCommas(objBody)) {
                    const t = stripComments(chunk).trim()
                    if (!t) continue
                    if (t.startsWith("...")) {
                      spread = true
                      continue
                    }
                    if (t.startsWith("[")) {
                      spread = true
                      continue
                    }
                    const named = t.match(/^(?:(["'])([A-Za-z0-9_$-]+)\1|([A-Za-z_$][A-Za-z0-9_$]*))\s*:/)
                    if (named) {
                      keys.push(named[2] ?? named[3])
                      continue
                    }
                    const shorthand = t.match(/^([A-Za-z_$][A-Za-z0-9_$]*)$/)
                    if (shorthand) keys.push(shorthand[1])
                  }
                } else {
                  argsKind = "dynamic"
                }
              }
              for (const name of cmdNames) {
                sites.push({ name, keys: [...keys], spread, argsKind, file: fileRel })
              }
            }
          }
        }
      }

      prevWord = ident
      prevChar = ident[ident.length - 1]
      i = end
      continue
    }

    if (!/\s/.test(ch)) {
      prevChar = ch
      prevWord = ""
    }
    i += 1
  }

  return sites
}

function parseTsInvocations(tsFiles) {
  const sites = []
  for (const file of tsFiles) {
    const fileRel = rel(file)
    const code = readFileSync(file, "utf8")
    sites.push(...parseTsInvocationsFromSource(code, fileRel))
  }
  return sites
}

/**
 * 校验 IPC 实参名与必填形参完整性（纯函数，#203.6 精确 camelCase/snake_case + 动态实参棘轮）：
 * - `argsKind === "dynamic"`：若传入 `dynamicAllowlist`，仅放行已登记条目，新增动态实参直接报错；
 * - `argsKind === "none"`：若 Rust 命令存在非 Option 必填形参，直接报错拦截；
 * - `argsKind === "object"`：按 Tauri 真实 `rename_all`（默认 camelCase）精确比对键名；无 spread 时校验全部必填形参。
 */
export function validateIpcParams(sites, commands, options = {}) {
  const { dynamicAllowlist = null } = options
  const problems = []
  const seenDynamicKeys = new Set()

  for (const site of sites) {
    const command = commands.get(site.name)
    if (!command) continue
    if (site.argsKind === "dynamic") {
      if (dynamicAllowlist) {
        const dynamicKey = `${String(site.file).split("\\").join("/")}::${site.name}`
        seenDynamicKeys.add(dynamicKey)
        if (!dynamicAllowlist.has(dynamicKey)) {
          problems.push(
            `${site.name} ← ${site.file}: 新增未登记动态 IPC 实参调用（禁止绕过静态参数检查，请改用对象字面量）`,
          )
        }
      }
      continue
    }

    const renameAll = command.renameAll ?? "camelCase"
    const expectedParams = new Set(command.params.map((p) => expectedJsParamName(p, renameAll)))
    const extra = site.keys.filter((key) => !expectedParams.has(key))
    const missing =
      site.argsKind === "none"
        ? command.requiredParams
        : site.spread
          ? []
          : command.requiredParams.filter(
              (p) => !site.keys.includes(expectedJsParamName(p, renameAll)),
            )

    if (extra.length > 0) {
      problems.push(
        `${site.name} ← ${site.file}: 多余或不匹配实参 ${extra.join(",")}（期望 ${renameAll}: ${[...expectedParams].join(",") || "无"}）`,
      )
    }
    if (missing.length > 0) {
      problems.push(`${site.name} ← ${site.file}: 缺实参 ${missing.join(",")}`)
    }
  }

  if (dynamicAllowlist) {
    for (const entry of [...dynamicAllowlist].sort()) {
      if (!seenDynamicKeys.has(entry)) {
        problems.push(`动态 IPC 实参白名单存在陈旧条目（请从 DYNAMIC_IPC_ARGS_ALLOWLIST 移除）: ${entry}`)
      }
    }
  }

  return problems
}

// ── 事件 topic ─────────────────────────────────────────────────────────────

const topicSignature = (pattern) => pattern.replace(/\$\{[^}]*\}/g, "\u0000").replace(/\{[^}]*\}/g, "\u0000")

/**
 * 从单个 Rust 源码字符串提取真实事件发射 topic（#203.5）：
 * - 先剥离注释与 `#[cfg(test)]` 块，避免注释/测试字符串伪造发射方；
 * - 严禁盲扫任意 `format!("...")`，仅提取 `.emit*` 实参（字面量、内联 `format!` 或同文件绑定变量/常量）
 *   与生产事件常量（`const *EVENT*`）。
 */
export function collectRustTopicsFromSource(code) {
  const signatures = new Set()
  const prod = stripRustCfgTestBlocks(stripRustComments(code))

  const constBindings = new Map()
  for (const m of prod.matchAll(/\bconst\s+([A-Z0-9_]+)\s*:\s*&(?:static\s+)?str\s*=\s*"([^"\n]+)"/g)) {
    constBindings.set(m[1], m[2])
    if (m[1].includes("EVENT")) {
      signatures.add(topicSignature(m[2]))
    }
  }

  const localBindings = new Map()
  const addBinding = (name, val) => {
    const list = localBindings.get(name) ?? []
    list.push(val)
    localBindings.set(name, list)
  }
  for (const m of prod.matchAll(/\blet\s+(?:mut\s+)?([a-z_][a-z0-9_]*)\s*(?::[^=]+)?=\s*format!\s*\(\s*"([^"\n]+)"/g)) {
    addBinding(m[1], m[2])
  }
  for (const m of prod.matchAll(/\blet\s+(?:mut\s+)?([a-z_][a-z0-9_]*)\s*(?::[^=]+)?=\s*"([^"\n]+)"/g)) {
    addBinding(m[1], m[2])
  }

  for (const m of prod.matchAll(/\.emit(?:_to|_filter)?(?:\s*::<[^>]*>)?\s*\(\s*([^,)\n]+)/g)) {
    const arg = m[1].trim()
    const strMatch = arg.match(/^"([^"\n]+)"$/)
    if (strMatch) {
      signatures.add(topicSignature(strMatch[1]))
      continue
    }
    const fmtMatch = arg.match(/^&?\s*format!\s*\(\s*"([^"\n]+)"/)
    if (fmtMatch) {
      signatures.add(topicSignature(fmtMatch[1]))
      continue
    }
    const identMatch = arg.match(/^&?\s*([A-Za-z_][A-Za-z0-9_]*)$/)
    if (identMatch) {
      const ident = identMatch[1]
      if (constBindings.has(ident)) {
        signatures.add(topicSignature(constBindings.get(ident)))
      }
      for (const boundVal of localBindings.get(ident) ?? []) {
        signatures.add(topicSignature(boundVal))
      }
    }
  }

  return signatures
}

function collectRustTopics(rustFiles) {
  const signatures = new Set()
  for (const file of rustFiles) {
    const code = readFileSync(file, "utf8")
    for (const sig of collectRustTopicsFromSource(code)) {
      signatures.add(sig)
    }
  }
  return signatures
}

/** 从 `{ file, code }` 列表收集生产代码监听的事件 topic（自动跳过 `.spec.` / `.test.` / `.bench.` / `test-helpers`）。 */
export function collectTsListenTopicsFromEntries(entries) {
  const topics = new Map()
  for (const { file, code } of entries) {
    if (isTestOrHelper(file)) continue
    const clean = stripComments(code)
    for (const m of clean.matchAll(/\blisten(?:<[^>]*>)?\(\s*(["'`])((?:(?!\1)[\s\S])*)\1/g)) {
      const topic = m[2]
      if (/^(?:plugin:|tauri:)/.test(topic)) continue
      if (topic.includes("${")) {
        topics.set(topicSignature(topic), { raw: topic, file, dynamic: true })
        continue
      }
      if (!/^[A-Za-z][\w:./-]*$/.test(topic)) continue
      topics.set(topicSignature(topic), { raw: topic, file, dynamic: false })
    }
  }
  return topics
}

function collectTsListenTopics(tsFiles) {
  const entries = []
  for (const file of tsFiles) {
    const fileRel = rel(file)
    if (isTestOrHelper(fileRel)) continue
    entries.push({ file: fileRel, code: readFileSync(file, "utf8") })
  }
  return collectTsListenTopicsFromEntries(entries)
}

// ── i18n 键集等价 ──────────────────────────────────────────────────────────

function flatten(node, prefix = "", out = []) {
  for (const [key, value] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === "object" && !Array.isArray(value)) flatten(value, path, out)
    else out.push(path)
  }
  return out
}

/** 扫描原始 JSON 文本，检出同一对象内的重复键（JSON.parse 会静默覆盖）。 */
export function findDuplicateJsonObjectKeys(source) {
  const duplicates = []
  let i = 0
  const n = source.length
  const skipWs = () => {
    while (i < n && (source[i] === " " || source[i] === "\t" || source[i] === "\r" || source[i] === "\n")) i++
  }
  const readString = () => {
    let out = ""
    i++ // 跳过起始引号
    while (i < n) {
      const ch = source[i++]
      if (ch === "\"") return out
      if (ch === "\\") {
        const esc = source[i++]
        if (esc === "u") {
          out += String.fromCharCode(parseInt(source.slice(i, i + 4), 16))
          i += 4
        } else if (esc === "n") out += "\n"
        else if (esc === "r") out += "\r"
        else if (esc === "t") out += "\t"
        else if (esc === "b") out += "\b"
        else if (esc === "f") out += "\f"
        else out += esc
      } else {
        out += ch
      }
    }
    return out
  }
  const parseValue = (prefix) => {
    skipWs()
    if (i >= n) return
    const ch = source[i]
    if (ch === "{") {
      i++
      const seen = new Set()
      skipWs()
      if (source[i] === "}") {
        i++
        return
      }
      while (i < n) {
        skipWs()
        if (source[i] !== "\"") break
        const key = readString()
        const fullPath = prefix ? `${prefix}.${key}` : key
        if (seen.has(key)) duplicates.push(fullPath)
        else seen.add(key)
        skipWs()
        if (source[i] === ":") i++
        parseValue(fullPath)
        skipWs()
        if (source[i] === ",") {
          i++
          continue
        }
        if (source[i] === "}") {
          i++
          break
        }
        break
      }
    } else if (ch === "[") {
      i++
      skipWs()
      if (source[i] === "]") {
        i++
        return
      }
      let idx = 0
      while (i < n) {
        parseValue(`${prefix}[${idx++}]`)
        skipWs()
        if (source[i] === ",") {
          i++
          continue
        }
        if (source[i] === "]") {
          i++
          break
        }
        break
      }
    } else if (ch === "\"") {
      readString()
    } else {
      while (i < n && !/[\s,}\]]/.test(source[i])) i++
    }
  }
  parseValue("")
  return [...new Set(duplicates)].sort()
}

/** 检出扁平化后重复出现的叶子键（例如扁平 `"a.b"` 与嵌套 `{ a: { b } }` 并存）。 */
export function findDuplicateFlattenedKeys(flatKeys) {
  const counts = new Map()
  for (const key of flatKeys) counts.set(key, (counts.get(key) ?? 0) + 1)
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([key]) => key)
    .sort()
}

/** 校验 zh/en 双语资源：零原始 JSON 同对象重复键、零扁平/嵌套冲突叶子键、键集完全一致。 */
export function validateI18nLocales(zhRaw, enRaw) {
  const formatSample = (items) =>
    `${items.slice(0, 20).join(", ")}${items.length > 20 ? ` …(+${items.length - 20})` : ""}`
  const zhRawDupes = findDuplicateJsonObjectKeys(zhRaw)
  const enRawDupes = findDuplicateJsonObjectKeys(enRaw)
  const zh = JSON.parse(zhRaw)
  const en = JSON.parse(enRaw)
  const zhFlat = flatten(zh)
  const enFlat = flatten(en)
  const zhFlatDupes = findDuplicateFlattenedKeys(zhFlat)
  const enFlatDupes = findDuplicateFlattenedKeys(enFlat)
  const zhKeys = new Set(zhFlat)
  const enKeys = new Set(enFlat)
  const onlyZh = [...zhKeys].filter((k) => !enKeys.has(k))
  const onlyEn = [...enKeys].filter((k) => !zhKeys.has(k))
  const details = []
  if (zhRawDupes.length > 0) details.push(`zh 存在 JSON 同对象重复键 (${zhRawDupes.length}): ${formatSample(zhRawDupes)}`)
  if (enRawDupes.length > 0) details.push(`en 存在 JSON 同对象重复键 (${enRawDupes.length}): ${formatSample(enRawDupes)}`)
  if (zhFlatDupes.length > 0) details.push(`zh 存在扁平/嵌套重复叶子键 (${zhFlatDupes.length}): ${formatSample(zhFlatDupes)}`)
  if (enFlatDupes.length > 0) details.push(`en 存在扁平/嵌套重复叶子键 (${enFlatDupes.length}): ${formatSample(enFlatDupes)}`)
  if (onlyZh.length > 0) details.push(`仅 zh 有: ${formatSample(onlyZh)}`)
  if (onlyEn.length > 0) details.push(`仅 en 有: ${formatSample(onlyEn)}`)
  return { ok: details.length === 0, zhCount: zhKeys.size, enCount: enKeys.size, details }
}

// ── 主流程 ─────────────────────────────────────────────────────────────────

export function main(argv = process.argv.slice(2)) {
  const jsonOut = argv.includes("--json")
  const failures = []
  const results = []

  const record = (name, ok, detail) => {
    results.push({ name, ok, detail })
    if (!ok) failures.push({ name, detail })
  }

  const tsFiles = walk(SRC, (n) => /\.(ts|tsx|mts)$/.test(n))
  const rustFiles = walk(RUST, (n) => n.endsWith(".rs"))
  const tsSourceCache = new Map()
  const rustSourceCache = new Map()
  const readTsCached = (file) => {
    let content = tsSourceCache.get(file)
    if (content === undefined) {
      content = readFileSync(file, "utf8")
      tsSourceCache.set(file, content)
    }
    return content
  }
  const readRustCached = (file) => {
    let content = rustSourceCache.get(file)
    if (content === undefined) {
      content = readFileSync(file, "utf8")
      rustSourceCache.set(file, content)
    }
    return content
  }
  const prodTsEntries = tsFiles
    .filter((f) => !isTestOrHelper(f) && !/(?:^|\/)__mocks__\//.test(rel(f)))
    .map((f) => ({ file: rel(f), code: readTsCached(f) }))
  const prodRustEntries = rustFiles
    .filter((f) => !isTestOrHelper(f))
    .map((f) => ({ file: rel(f), code: readRustCached(f) }))
  const commands = parseCommandSignatures(rustFiles)
  const productionInvocations = parseTsInvocations(tsFiles).filter((site) => !isTestOrHelper(site.file))

  function checkIpcRegistry() {
    const handler = parseHandlerRegistrations()
    if (handler === null) {
      record("ipc/generate_handler", false, ["lib.rs 未找到 generate_handler! 清单"])
      return
    }
    const handlerSet = new Set(handler)
    const commandSet = new Set(commands.keys())

    const missingInRust = [...handler].filter((name) => !commandSet.has(name))
    record(
      "ipc/handler-declares-command",
      missingInRust.length === 0,
      missingInRust.length === 0
        ? [`${handler.length} 条注册命令均有 #[tauri::command] 定义`]
        : missingInRust.map((name) => `generate_handler! 注册但无 #[tauri::command] 定义: ${name}`),
    )

    const unregistered = [...commandSet].filter((name) => !handlerSet.has(name))
    record(
      "ipc/command-is-registered",
      unregistered.length === 0,
      unregistered.length === 0
        ? [`${commandSet.size} 个命令全部进入 invoke_handler`]
        : unregistered.map((name) => `已定义但未注册（前端 invoke 必然失败）: ${name} ← ${commands.get(name).file}`),
    )

    const unknown = [
      ...new Set(productionInvocations.filter((s) => !commandSet.has(s.name)).map((s) => `${s.name} ← ${s.file}`)),
    ]
    record(
      "ipc/invoke-has-command",
      unknown.length === 0,
      unknown.length === 0
        ? [`${productionInvocations.length} 处 invoke 全部命中 Rust 命令`]
        : unknown.map((u) => `invoke 无对应 Rust 命令: ${u}`),
    )
  }

  function checkIpcParams() {
    const problems = validateIpcParams(productionInvocations, commands, {
      dynamicAllowlist: DYNAMIC_IPC_ARGS_ALLOWLIST,
    })
    record(
      "ipc/param-names",
      problems.length === 0,
      problems.length === 0
        ? [`${productionInvocations.length} 处 invoke 实参名与 Rust 形参精确一致（动态实参白名单 ${DYNAMIC_IPC_ARGS_ALLOWLIST.size} 处受控）`]
        : problems,
    )
  }

  function checkEvents() {
    const rustTopics = collectRustTopics(rustFiles)
    const tsTopics = collectTsListenTopics(tsFiles)
    const orphans = []
    for (const [signature, info] of tsTopics) {
      if (rustTopics.has(signature)) continue
      orphans.push(`${info.raw} ← ${info.file}（Rust 侧无同名/同形发射点）`)
    }
    record(
      "events/listen-has-emitter",
      orphans.length === 0,
      orphans.length === 0 ? [`${tsTopics.size} 个前端监听 topic 均有 Rust 发射方`] : orphans,
    )
  }

  function checkI18n() {
    const zhRaw = readFileSync(join(SRC, "i18n/zh.json"), "utf8")
    const enRaw = readFileSync(join(SRC, "i18n/en.json"), "utf8")
    const res = validateI18nLocales(zhRaw, enRaw)
    record(
      "i18n/key-parity",
      res.ok,
      res.ok ? [`zh/en 各 ${res.zhCount} 键，键集完全一致（无重复键）`] : res.details,
    )
  }

  function checkViews() {
    const store = readFileSync(join(SRC, "stores/wiki-store.ts"), "utf8")
    const unionSource = store.match(/activeView:\s*([^\n]+)/)
    if (!unionSource) {
      record("views/union", false, ["wiki-store.ts 未找到 activeView 联合类型"])
      return
    }
    let unionExpr = unionSource[1]
    if (/\bAppActiveView\b/.test(unionExpr)) {
      const appConfigTypes = readFileSync(join(SRC, "types/app-config.ts"), "utf8")
      const extracted = appConfigTypes.match(/export type AppActiveView\s*=([\s\S]*?)(?:\r?\n\s*\r?\n|\r?\nexport |\r?\ninterface |\r?\ntype |$)/)
      if (!extracted) {
        record("views/union", false, ["types/app-config.ts 未找到 AppActiveView 联合类型"])
        return
      }
      unionExpr = extracted[1]
    }
    const matchedLiterals = unionExpr.match(/"([^"]+)"/g)
    if (!matchedLiterals || matchedLiterals.length === 0) {
      record("views/union", false, ["activeView 未解析到任何视图字面量"])
      return
    }
    const union = [...new Set(matchedLiterals.map((s) => s.slice(1, -1)))]
    const contentArea = stripComments(readFileSync(join(SRC, "components/layout/content-area.tsx"), "utf8"))
    // 引号风格不构成豁免：单引号 case 躲过门禁就等于门禁在说谎
    const cases = new Set(
      [...contentArea.matchAll(/case\s+["']([^"']+)["']/g)].map((m) => m[1]),
    )
    const conditions = new Set(
      [...contentArea.matchAll(/activeView\s*===?\s*["']([^"']+)["']/g)].map((m) => m[1]),
    )
    const nav = readFileSync(join(SRC, "components/layout/nav-items.ts"), "utf8")
    const navViews = new Set([...nav.matchAll(/view:\s*["']([^"']+)["']/g)].map((m) => m[1]))

    const dead = union.filter((v) => !cases.has(v) && !conditions.has(v))
    record(
      "views/union-is-renderable",
      dead.length === 0,
      dead.length === 0
        ? [`${union.length} 个视图 = ${cases.size} 渲染 + ${conditions.size} 条件`]
        : dead.map((v) => `activeView 成员无渲染分支（点开落到 default）: ${v}`),
    )

    const strayCases = [...cases].filter((v) => !union.includes(v))
    record(
      "views/case-in-union",
      strayCases.length === 0,
      strayCases.length === 0 ? ["content-area 全部 case 均在 activeView union 内"] : strayCases.map((v) => `case "${v}" 不在 activeView union`),
    )

    const strayNav = [...navViews].filter((v) => !union.includes(v))
    record(
      "views/nav-in-union",
      strayNav.length === 0,
      strayNav.length === 0 ? [`${navViews.size} 个导航项均在 union 内`] : strayNav.map((v) => `导航项 view "${v}" 不在 activeView union`),
    )
  }

  function checkVersion() {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version
    const pkgLock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"))
    const pkgLockVersion = pkgLock.version
    const pkgLockRootPkgVersion = pkgLock.packages?.[""]?.version
    const tauri = JSON.parse(readFileSync(join(ROOT, "src-tauri/tauri.conf.json"), "utf8")).version
    const cargo = readFileSync(join(ROOT, "src-tauri/Cargo.toml"), "utf8").match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1]
    const changelogTs = readFileSync(join(SRC, "lib/changelog.ts"), "utf8").match(/version:\s*"([^"]+)"/)?.[1]
    const changelogMd = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8").match(/^##\s*\[([^\]]+)\]/m)?.[1]
    const readmeBadge = readFileSync(join(ROOT, "README.md"), "utf8").match(/badge\/version-([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)-blue/)?.[1]
    const downloadDocText = readFileSync(join(ROOT, "docs-site/src/content/docs/download.md"), "utf8")
    const downloadSyncBlock = downloadDocText.match(/<!--\s*release-sync:latest:start\s*-->([\s\S]*?)<!--\s*release-sync:latest:end\s*-->/)?.[1] ?? downloadDocText
    const downloadDoc = downloadSyncBlock.match(/\*\*v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\*\*/)?.[1]
    const docsSiteReadmeText = readFileSync(join(ROOT, "docs-site/README.md"), "utf8")
    const docsSiteReadme = docsSiteReadmeText.match(/当前\s*`([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)`/)?.[1]
    const claudeMdText = readFileSync(join(ROOT, "CLAUDE.md"), "utf8")
    const claudeMd = claudeMdText.match(/当前主干版本\*\*：`v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)`/)?.[1]
    const contributingMdText = readFileSync(join(ROOT, "CONTRIBUTING.md"), "utf8")
    const contributingMd = contributingMdText.match(/当前\s*`v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)`/)?.[1]
    const sources = {
      "package.json": pkg,
      "package-lock.json(version)": pkgLockVersion,
      'package-lock.json(packages[""].version)': pkgLockRootPkgVersion,
      "tauri.conf.json": tauri,
      "Cargo.toml": cargo,
      "changelog.ts": changelogTs,
      "CHANGELOG.md": changelogMd,
      "README.md": readmeBadge,
      "download.md": downloadDoc,
      "docs-site/README.md": docsSiteReadme,
      "CLAUDE.md": claudeMd,
      "CONTRIBUTING.md": contributingMd,
    }
    const distinct = [...new Set(Object.values(sources).filter(Boolean))]
    const details = Object.entries(sources).map(([file, version]) => `${file}=${version ?? "缺失"}`)
    const ok = distinct.length === 1 && Object.values(sources).every(Boolean)
    record("version/single-source", ok, ok ? [`全部 ${Object.keys(sources).length} 处版本源一致: ${pkg}`] : [`版本源不一致: ${details.join(" / ")}`])

    const securityPath = join(ROOT, "SECURITY.md")
    if (existsSync(securityPath) && typeof pkg === "string") {
      const m = pkg.match(/^(\d+)\.(\d+)\.\d+/)
      const expectedBranch = m ? `${m[1]}.${m[2]}` : null
      const secText = readFileSync(securityPath, "utf8")
      const supportedBranch = secText.match(/\|\s*`(\d+\.\d+)\.x`\s*\|\s*支持安全修复/)?.[1] ?? null
      const eolBranch = secText.match(/\|\s*`<\s*(\d+\.\d+)\.0`\s*\|\s*不再维护/)?.[1] ?? null
      const secOk = Boolean(expectedBranch && supportedBranch === expectedBranch && eolBranch === expectedBranch)
      record(
        "version/security-policy-branch",
        secOk,
        secOk
          ? [`SECURITY.md 支持分支 ${supportedBranch}.x 与当前主干 ${pkg} 一致`]
          : [`SECURITY.md 支持分支漂移: 期望 ${expectedBranch}.x / < ${expectedBranch}.0，实际 ${supportedBranch ?? "缺失"}.x / < ${eolBranch ?? "缺失"}.0`],
      )
    }
  }

  function checkDocsHonesty() {
    const requiredTargets = [
      "README.md",
      "CHANGELOG.md",
      "src/lib/changelog.ts",
      "docs-site/src/content/docs/download.md",
      "RELEASING.md",
      "CONTRIBUTING.md",
      "CLAUDE.md",
    ]
    const optionalTargets = ["docs/ARCHITECTURE.md", "docs-site/README.md"]
    const missingRequired = requiredTargets.filter((relPath) => !existsSync(join(ROOT, relPath)))
    const docsSiteRoot = join(ROOT, "docs-site", "src", "content", "docs")
    const docsSiteMarkdown = walk(docsSiteRoot, (p) => /\.mdx?$/i.test(p)).map((abs) =>
      relative(ROOT, abs).split("\\").join("/"),
    )
    const targetSet = new Set([
      ...requiredTargets.filter((relPath) => existsSync(join(ROOT, relPath))),
      ...optionalTargets.filter((relPath) => existsSync(join(ROOT, relPath))),
      ...docsSiteMarkdown,
    ])
    const entries = [...targetSet]
      .sort()
      .map((relPath) => ({ file: relPath, content: readFileSync(join(ROOT, relPath), "utf8") }))
    const report = validateDocsHonesty(entries)
    const missingDetails = missingRequired.map((relPath) => `核心公开/治理文档缺失（fail-closed）: ${relPath}`)
    const allDetails = [...missingDetails, ...report.details]
    record(
      "docs/honesty-claims",
      allDetails.length === 0,
      allDetails.length === 0
        ? [`已校验 ${entries.length} 份公开/发布文档，零未经实证的 ISO 满分、自评 10/10 或 100% 满分覆盖率宣称`]
        : allDetails,
    )
  }

  function checkCapabilities() {
    const capabilities = JSON.parse(readFileSync(join(ROOT, "src-tauri/capabilities/default.json"), "utf8"))
    const declared = capabilities.permissions.map((p) => (typeof p === "string" ? p : p.identifier))
    const usedPlugins = new Set()
    let usesOnCloseRequested = false
    for (const file of tsFiles) {
      if (isTestOrHelper(rel(file))) continue
      const code = readTsCached(file)
      for (const m of code.matchAll(/["']@tauri-apps\/plugin-([a-z-]+)["']/g)) usedPlugins.add(m[1])
      if (/\bonCloseRequested\s*\(/.test(code)) usesOnCloseRequested = true
    }
    const missing = [...usedPlugins].filter(
      (plugin) => !declared.some((perm) => perm === `${plugin}:default` || perm.startsWith(`${plugin}:`)),
    )
    const issues = missing.map((p) => `使用了 @tauri-apps/plugin-${p} 但 capabilities/default.json 未授权 ${p}:*`)
    if (usesOnCloseRequested && !declared.includes("core:window:allow-destroy")) {
      issues.push("前端注册了 onCloseRequested 但 capabilities/default.json 缺少 core:window:allow-destroy（Tauri v2 放行关闭会触发 ACL 拒识）")
    }
    const forbiddenHttpPerms = declared.filter((perm) => perm === "http:default" || perm.startsWith("http:"))
    if (forbiddenHttpPerms.length > 0) {
      issues.push(`capabilities/default.json 禁止授权 tauri-plugin-http 旁路权限（发现: ${forbiddenHttpPerms.join(", ")}），所有外网 HTTP 必须走 Rust safe_http_fetch 单一出口`)
    }
    const libRs = readFileSync(join(ROOT, "src-tauri/src/lib.rs"), "utf8")
    if (/EXIT_CONFIRM_OPEN|确定要退出小说写作助手吗/.test(libRs)) {
      issues.push("src-tauri/src/lib.rs 仍残留硬编码原生退出确认弹窗，与前端 useUnsavedCloseGuard 单真源冲突")
    }
    if (/\btauri_plugin_http::init\s*\(/.test(libRs)) {
      issues.push("src-tauri/src/lib.rs 禁止重新注册 tauri_plugin_http::init()，防止绕过 safe_http_fetch 的 DNS-pinning SSRF 防护")
    }
    const pkgJson = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
    if (pkgJson.dependencies?.["@tauri-apps/plugin-http"] || pkgJson.devDependencies?.["@tauri-apps/plugin-http"]) {
      issues.push("package.json 禁止声明 @tauri-apps/plugin-http 依赖，所有外网请求必须走 Rust safe_http_fetch")
    }
    record(
      "caps/plugin-permission",
      issues.length === 0,
      issues.length === 0
        ? [`${usedPlugins.size} 个前端插件权限与窗口关闭 ACL 均在 capabilities 内（单一 i18n 关闭确认真源 + 无 tauri-plugin-http 旁路）`]
        : issues,
    )
  }

  function checkAtlas() {
    const path = join(SRC, "lib/novel/module-atlas.generated.json")
    const atlas = JSON.parse(readFileSync(path, "utf8"))
    const modules = atlas.modules ?? []
    const stats = atlas.stats ?? {}
    const derived = {
      modules: modules.length,
      reachable: modules.filter((m) => m.r).length,
      unwired: modules.filter((m) => !m.r).length,
      orphan: modules.filter((m) => m.o).length,
      specOnly: modules.filter((m) => m.x).length,
      barrelOnly: modules.filter((m) => m.b).length,
      edges: modules.reduce((sum, m) => sum + (m.i?.length ?? 0), 0),
    }
    const drift = Object.entries(derived).filter(([key, value]) => stats[key] !== value)
    const indexProblems = []
    modules.forEach((m, index) => {
      for (const out of m.i ?? []) {
        if (out < 0 || out >= modules.length) indexProblems.push(`${m.p} 出边越界: ${out}（当前 ${index}）`)
      }
    })
    const details = [
      ...drift.map(([key, value]) => `stats.${key}=${stats[key]} 与实测 ${value} 不符`),
      ...indexProblems.slice(0, 10),
    ]
    record(
      "atlas/internal-consistency",
      details.length === 0,
      details.length === 0
        ? [`atlas ${stats.modules} 模块 / ${stats.edges} 边，统计与索引自洽`]
        : details,
    )
  }

  function checkNovelJsonWriters() {
    const report = validateNovelJsonWriters({ tsEntries: prodTsEntries, rustEntries: prodRustEntries })
    record(
      "novel/single-writer-allowlist",
      report.ok,
      report.ok
        ? [`${report.observed.size} 类 .novel/**/*.json 落盘目标全部位于单一/受控写入者 allowlist 内`]
        : report.details,
    )
  }

  function checkStatusJsonClosure() {
    const statusContractSource = readFileSync(join(SRC, "lib/novel/novel-session-status.ts"), "utf8")
    const workflowDraftToolsSource = loadWorkflowDraftToolsSource(SRC)
    const controlKernelSource = readFileSync(join(SRC, "lib/novel/control-plane/control-kernel.ts"), "utf8")
    const report = validateStatusJsonClosure({
      tsEntries: prodTsEntries,
      statusContractSource,
      workflowDraftToolsSource,
      controlKernelSource,
    })
    record(
      "novel/status-rw-closure",
      report.ok,
      report.ok
        ? [
            `.novel/status.json 唯一写入口 (novel-session-status.ts) + ${report.checkedFields.length} 个阻塞状态字段读写闭环`,
          ]
        : report.details,
    )
  }

  function checkAtlasRatchet() {
    const path = join(SRC, "lib/novel/module-atlas.generated.json")
    const atlas = JSON.parse(readFileSync(path, "utf8"))
    const report = validateAtlasWave3Ratchet(atlas)
    record(
      "atlas/wave3-ratchet",
      report.ok,
      report.ok
        ? [
            `atlas Wave 4 棘轮通过：unwired=${report.actual.unwired} <= ${ATLAS_WAVE3_RATCHET.maxUnwired}，specOnly=${report.actual.specOnly} <= ${ATLAS_WAVE3_RATCHET.maxSpecOnly}`,
          ]
        : report.details,
    )
  }

  function checkSizeRatchet() {
    const report = runSizeRatchetCheck(ROOT)
    record(
      "maintainability/size-ratchet",
      report.ok,
      report.ok
        ? [
            `体积棘轮通过：${report.summary.scannedFiles} 个生产文件 / ${report.summary.scannedFunctions} 个函数（基线 ${report.summary.baselineFiles} 文件、${report.summary.baselineFunctions} 函数）`,
          ]
        : report.details,
    )
  }

  function checkComplexityRatchet() {
    const report = runComplexityRatchetCheck(ROOT)
    record(
      "maintainability/complexity-ratchet",
      report.ok,
      report.ok
        ? [
            `圈复杂度棘轮通过：${report.summary.scannedFiles} 个生产文件 / ${report.summary.scannedFunctions} 个函数（基线复杂度 ${report.summary.baselineComplexity} 项、嵌套深度 ${report.summary.baselineMaxDepth} 项）`,
          ]
        : report.details,
    )
  }

  function checkV8IgnoreRatchet() {
    const report = runV8IgnoreRatchetCheck(ROOT)
    record(
      "testing/v8-ignore-ratchet",
      report.ok,
      report.ok
        ? [
            `v8 ignore 棘轮通过：当前共 ${report.summary.total} 处（基线 ${report.summary.baselineTotal} 处，涉及 ${report.summary.files} 个文件）`,
          ]
        : report.details,
    )
  }

  function checkUxGuards() {
    const report = runUxGuardsCheck(ROOT)
    record(
      "ux/a11y-and-confirm-guards",
      report.ok,
      report.ok
        ? [
            `UX 守卫通过：扫描 ${report.summary.scannedSrcFiles} 个源码文件、${report.summary.scannedUiFiles} 个 UI 原语（index.html lang="zh-CN"）`,
          ]
        : report.details,
    )
  }

  function checkPanicGuardCoverage() {
    const report = runPanicGuardCheck(ROOT)
    record(
      "rust/panic-guard-coverage",
      report.ok,
      report.ok
        ? [
            `Rust panic_guard 全覆盖：${report.summary.coveredTotal}/${report.summary.totalRegistered} 个命令已保护（直接 ${report.summary.directGuarded} + 委托 ${report.summary.delegatedGuarded}）`,
          ]
        : report.details,
    )
  }

  function checkStreamChatFacade() {
    const report = runStreamChatFacadeCheck(ROOT)
    record(
      "ai/stream-chat-facade",
      report.ok,
      report.ok
        ? [
            `streamChat 门面守卫通过：扫描 ${report.summary.scannedFiles} 个源码文件（允许清单 ${report.summary.allowlistCount}，条件 failover ${report.summary.pairedFailoverCount}）`,
          ]
        : report.details,
    )
  }

  function checkSilentCatchRatchet() {
    const report = runSilentCatchCheck(ROOT)
    const detail = report.ok
      ? [
          `静默 catch AST 棘轮通过：${report.summary.total}/${report.summary.baselineTotal} 处（${report.summary.files} 个文件，${report.summary.anchorCount} 个零容忍锚点为 0）`,
          ...report.decreased,
        ]
      : report.details
    record("maintainability/silent-catch-ratchet", report.ok, detail)
  }

  function checkGhostDeps() {
    const report = runGhostDepsCheck(ROOT)
    record("dependencies/no-ghost-deps", report.ok, report.details)
  }

  function checkUxIdleMountGuard() {
    const report = runUxIdleMountGuardCheck(ROOT)
    record("ux/idle-mount-guard", report.ok, report.details)
  }

  function checkLicenseHeaders() {
    const report = runLicenseHeadersCheck(ROOT)
    record("legal/license-headers", report.ok, report.details)
  }

  function checkTauriPluginVersionParity() {
    const pkgJson = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
    const pkgLockPath = join(ROOT, "package-lock.json")
    const pkgLock = existsSync(pkgLockPath) ? JSON.parse(readFileSync(pkgLockPath, "utf8")) : null
    const cargoLock = readFileSync(join(ROOT, "src-tauri/Cargo.lock"), "utf8")
    const report = validateTauriPluginVersionParity({ pkgJson, pkgLock, cargoLock })
    record("deps/tauri-plugin-version-parity", report.ok, report.details)
  }

  const checks = [
    checkIpcRegistry,
    checkIpcParams,
    checkEvents,
    checkI18n,
    checkViews,
    checkVersion,
    checkDocsHonesty,
    checkCapabilities,
    checkAtlas,
    checkNovelJsonWriters,
    checkStatusJsonClosure,
    checkAtlasRatchet,
    checkSizeRatchet,
    checkComplexityRatchet,
    checkV8IgnoreRatchet,
    checkUxGuards,
    checkPanicGuardCoverage,
    checkStreamChatFacade,
    checkSilentCatchRatchet,
    checkGhostDeps,
    checkUxIdleMountGuard,
    checkLicenseHeaders,
    checkTauriPluginVersionParity,
  ]

  for (const check of checks) {
    try {
      check()
    } catch (error) {
      record(check.name, false, [`检查抛错: ${error instanceof Error ? error.message : String(error)}`])
    }
  }

  if (jsonOut) {
    process.stdout.write(`${JSON.stringify({ ok: failures.length === 0, results }, null, 2)}\n`)
  } else {
    for (const { name, ok, detail } of results) {
      process.stdout.write(`${ok ? "PASS" : "FAIL"} ${name}\n`)
      for (const line of detail) process.stdout.write(`     ${line}\n`)
    }
    const passed = results.filter((r) => r.ok).length
    process.stdout.write(`\n[check-consistency] RESULT: ${passed}/${results.length} passed\n`)
  }

  return failures.length === 0 ? 0 : 1
}

// ── Check #16b: 公开/发布文档诚实度守卫（拦截未经实证的满分宣称）─────────────────

function parseCargoLockPackageVersions(cargoLock) {
  const map = new Map()
  const blocks = String(cargoLock ?? "").split(/\r?\n\[\[package\]\]\r?\n/)
  for (const block of blocks) {
    const nameMatch = block.match(/^name\s*=\s*"([^"]+)"/m)
    const verMatch = block.match(/^version\s*=\s*"([^"]+)"/m)
    if (nameMatch && verMatch && !map.has(nameMatch[1])) {
      map.set(nameMatch[1], verMatch[1])
    }
  }
  return map
}

function toMajorMinor(version) {
  const m = String(version ?? "").trim().match(/(\d+)\.(\d+)/)
  return m ? `${m[1]}.${m[2]}` : null
}

export function validateTauriPluginVersionParity({ pkgJson, pkgLock = null, cargoLock = "" }) {
  const deps = { ...(pkgJson?.dependencies ?? {}), ...(pkgJson?.devDependencies ?? {}) }
  const rustVersions = parseCargoLockPackageVersions(cargoLock)
  const lockPackages = pkgLock?.packages ?? {}
  const checked = []
  const issues = []

  for (const [depName, declaredRange] of Object.entries(deps).sort(([a], [b]) => a.localeCompare(b))) {
    let rustCrate = null
    let label = null
    if (depName === "@tauri-apps/api") {
      rustCrate = "tauri"
      label = "api"
    } else {
      const match = depName.match(/^@tauri-apps\/plugin-([a-z0-9-]+)$/)
      if (!match) continue
      const pluginSlug = match[1]
      rustCrate = `tauri-plugin-${pluginSlug}`
      label = pluginSlug
    }
    const jsVersion = lockPackages[`node_modules/${depName}`]?.version ?? String(declaredRange).replace(/^[~^]/, "")
    const rustVersion = rustVersions.get(rustCrate)
    if (!rustVersion) {
      issues.push(`${depName}@${jsVersion} 缺少对应的 Rust crate ${rustCrate}（Cargo.lock）`)
      continue
    }
    const jsMm = toMajorMinor(jsVersion)
    const rustMm = toMajorMinor(rustVersion)
    if (!jsMm || !rustMm || jsMm !== rustMm) {
      issues.push(`${depName}@${jsVersion} 与 ${rustCrate}@${rustVersion} 主/次版本不一致（${jsMm ?? "未知"} vs ${rustMm ?? "未知"}）`)
      continue
    }
    checked.push(`${label}: ${jsVersion}<->${rustVersion}`)
  }

  return {
    ok: issues.length === 0,
    checked,
    details:
      issues.length === 0
        ? [`${checked.length} 个 Tauri JS↔Rust 核心/插件主/次版本一致: ${checked.join(", ")}`]
        : issues,
  }
}

const BANNED_OVERCLAIM_PATTERNS = [
  { label: "ISO 25010 全项 5/5 满分宣称", re: /ISO\/IEC\s+25010:2023\s*(?:全项\s*5\/5|all\s+5\/5)/i },
  { label: "38 子特性全部满分宣称", re: /38\s*子特性全部满分/ },
  { label: "100% 满分覆盖率宣称", re: /100%\s*满分(?:测试)?覆盖率/ },
  { label: "vitest coverage 100% 全维宣称", re: /vitest\s+coverage\s+100%\s+stmts\/branch\/funcs\/lines/i },
  { label: "未经独立验证的六维全 10 自评宣称", re: /六维全\s*10|10\.0\s+all\s+six\s+dimensions/i },
  { label: "未经独立验证的 ISO 26531/14764/12207/21840 全过宣称", re: /ISO\/IEC\/IEEE\s+26531[^\n]{0,140}(?:专项评估全过|评估全过|assessments\s+all\s+pass)/i },
  { label: "未经独立验证的分项 10 分自评宣称", re: /dev\s*10\s*\/\s*editor-UX\s*10\s*\/\s*QA\s*10|软件开发\s*10\s*\/\s*编辑·UX\s*10\s*\/\s*质量\s*QA\s*10/i },
]

export function validateDocsHonesty(entries = []) {
  const details = []
  for (const entry of entries) {
    const lines = String(entry.content ?? "").split(/\r?\n/)
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx]
      for (const rule of BANNED_OVERCLAIM_PATTERNS) {
        if (rule.re.test(line)) {
          details.push(`${entry.file}:${idx + 1} 存在禁止的未经实证宣称（${rule.label}）`)
        }
      }
    }
  }
  return { ok: details.length === 0, details }
}

// ── Check #15: .novel/**/*.json 单一写入者 allowlist（TS + Rust）───────────────────

export const NOVEL_JSON_WRITER_ALLOWLIST = {
  // 受控多写入者（主写入者 + 灾难恢复 / 原子备份 / 多入口同步，缺一需审计）
  ".novel/status.json": [
    "src/lib/novel/novel-session-status.ts",
    "src-tauri/src/canon/export.rs",
    "src-tauri/src/commands/project.rs",
    "src-tauri/src/snapshot_timemachine.rs",
  ],
  ".novel/projection-status.json": [
    "src/lib/novel/projection-status-ledger.ts",
    "src-tauri/src/batch_replace.rs",
    "src-tauri/src/snapshot_timemachine.rs",
  ],
  ".novel/book-rules.json": [
    "src/lib/novel/planning/book-rules.ts",
    "src/lib/novel/skills/craft-preset-applier.ts",
  ],
  ".novel/character-states.json": [
    "src-tauri/src/snapshot_timemachine.rs",
  ],
  ".novel/foreshadowing-tracker.json": [
    "src-tauri/src/snapshot_timemachine.rs",
  ],
  // Phase 3 (#115) 合并后的 4 个域物理存储容器（与 status.json / projection-status.json 合计 6 文件 <= 7）
  ".novel/characters-store.json": [
    "src/lib/novel/domain-store-containers.ts",
    "src-tauri/src/snapshot_timemachine.rs",
  ],
  ".novel/plot-store.json": [
    "src/lib/novel/domain-store-containers.ts",
    "src-tauri/src/snapshot_timemachine.rs",
  ],
  ".novel/ledgers-store.json": [
    "src/lib/novel/domain-store-containers.ts",
    "src-tauri/src/snapshot_timemachine.rs",
  ],
  ".novel/summaries-store.json": [
    "src/lib/novel/domain-store-containers.ts",
    "src-tauri/src/snapshot_timemachine.rs",
  ],
  ".novel/timeline.json": [
    "src/lib/novel/planning/timeline.ts",
    "src-tauri/src/snapshot_timemachine.rs",
  ],
  ".novel/facts.json": [
    "src/lib/novel/chapter/chapter-ingest-commit.ts",
    "src/lib/novel/chapter/chapter-ingest-extraction.ts",
    "src/lib/novel/canon/auto-supersede-engine.ts",
  ],
  ".novel/style-exemplars.json": [
    "src/lib/novel/de-ai/style-exemplars-loader.ts",
    "src-tauri/src/commands/exemplar_commands.rs",
  ],
  ".novel/community-summaries/*.json": [
    "src/lib/novel/memory/community-summary.ts",
    "src/lib/novel/memory/community-summary-recovery.ts",
  ],
  ".novel/drafts/*.json": [
    "src/lib/novel/novel-session-status.ts",
  ],
  ".novel/book-optimization-drafts/*.json": [
    "src/lib/novel/book-optimization/drafts.ts",
  ],
  // 零 API Key 记忆闭环暂存区（仅写入 staging，绝不直写正式记忆）
  ".novel/staging/snapshots/ch-*.json": [
    "src/lib/mcp/snapshot-staging-tool.ts",
  ],

  // projection-store 与域容器通用原子写实现自身（调用方经 createAtomicJsonStore / domain-store-containers 归口校验）
  ".novel/*.json": [
    "src/lib/novel/projection-store.ts",
    "src/lib/novel/domain-store-containers.ts",
  ],

  // 时光机兼容历史状态文件恢复（仅限 snapshot_timemachine.rs 原子回滚）
  ".novel/characters.json": ["src-tauri/src/snapshot_timemachine.rs"],
  ".novel/entities.json": ["src-tauri/src/snapshot_timemachine.rs"],
  ".novel/events.json": ["src-tauri/src/snapshot_timemachine.rs"],
  ".novel/foreshadowing.json": ["src-tauri/src/snapshot_timemachine.rs"],
  ".novel/relations.json": ["src-tauri/src/snapshot_timemachine.rs"],
  ".novel/worldbuilding.json": ["src-tauri/src/snapshot_timemachine.rs"],

  // 单一写入者真源 / 投影 / 账本 / 遥测 JSON
  ".novel/status.corrupt-*.json": ["src/lib/novel/novel-session-status.ts"],
  ".novel/projection-status.corrupt-*.json": ["src/lib/novel/projection-status-ledger.ts"],
  ".novel/aura-evolution.json": ["src/lib/novel/character/aura-evolution.ts"],
  ".novel/canonical-terms.json": ["src/lib/novel/planning/canonical-terms.ts"],
  ".novel/chapter-summaries.json": ["src-tauri/src/snapshot_timemachine.rs"],
  ".novel/chapter-workspace.json": ["src/lib/novel/chapter/chapter-workspace.ts"],
  ".novel/character-workstation.json": ["src/lib/novel/character/character-workstation-store.ts"],
  ".novel/cognition-state.json": ["src-tauri/src/snapshot_timemachine.rs"],
  ".novel/continuity-overrides.json": ["src/lib/novel/review/continuity-overrides-store.ts"],
  ".novel/director-pipeline.json": ["src/lib/novel/planning/director-pipeline-store.ts"],
  ".novel/director-stage-artifacts.json": ["src/lib/novel/planning/director-auto-advance.ts"],
  ".novel/emotion-ledger.json": ["src/lib/novel/planning/emotion-ledger.ts"],
  ".novel/emotional-arcs.json": ["src-tauri/src/snapshot_timemachine.rs"],
  ".novel/encounter-matrix.json": ["src-tauri/src/snapshot_timemachine.rs"],
  ".novel/export-history.json": ["src/lib/export/pdf-export-gate.ts"],
  ".novel/fanfic-merge-pending.json": ["src/lib/novel/canon/fanfic-canon-import.ts"],
  ".novel/invariants.json": ["src/lib/novel/canon/declarative-invariants.ts"],
  ".novel/pacing-blueprint.json": ["src/lib/novel/planning/pacing-blueprint.ts"],
  ".novel/secrecy-locks.json": ["src/lib/novel/canon/secrecy-locks.ts"],
  ".novel/account-state.json": ["src/lib/novel/canon/account-state-store.ts"],
  ".novel/draft-accept-jobs.json": ["src/lib/mcp/draft-accept-jobs.ts"],
  ".novel/entity-aliases.json": ["src/lib/novel/canon/entity-alias-store.ts"],
  ".novel/narrative-state.json": ["src/lib/novel/planning/narrative-state.ts"],
  ".novel/outline-model.json": ["src/lib/novel/planning/outline-model-store.ts"],
  ".novel/particle-ledger.json": ["src-tauri/src/snapshot_timemachine.rs"],
  ".novel/post-accept-proposals.json": ["src/lib/novel/chapter/accept-draft-with-ingest.ts"],
  ".novel/project-meta.json": ["src/lib/novel/project-meta.ts"],
  ".novel/prompt-overrides.json": ["src/lib/novel/skills/prompt-overrides-store.ts"],
  ".novel/promotions.json": ["src/lib/novel/memory/promotion-bridge.ts"],
  ".novel/reference-bindings.json": ["src/lib/novel/memory/reference-binding.ts"],
  ".novel/resource-ledger.json": ["src-tauri/src/snapshot_timemachine.rs"],
  ".novel/revision-feedback.json": ["src/lib/novel/review/revision-feedback.ts"],
  ".novel/segment-summaries.json": ["src/lib/novel/context/segment-summary.ts"],
  ".novel/source-taint-ledger.json": ["src/lib/novel/memory/source-taint-tracker.ts"],
  ".novel/story-compass.json": ["src/lib/novel/planning/story-compass.ts"],
  ".novel/subplot-board.json": ["src-tauri/src/snapshot_timemachine.rs"],
  ".novel/technique-preference.json": ["src/lib/novel/memory/technique-preference.ts"],
  ".novel/user-asset-refs.json": ["src/lib/novel/memory/user-asset-domain.ts"],
  ".novel/user-memory.json": ["src/lib/user-memory/store.ts"],
  ".novel/workflow-config.json": ["src/lib/novel/control-plane/workflow-config-store.ts"],
  ".novel/world-blueprint.json": ["src/lib/novel/planning/world-blueprint.ts"],
  ".novel/world-topology.json": ["src/lib/novel/planning/world-topology.ts"],
  ".novel/causal-graph.json": ["src/lib/novel/planning/causal-chain-graph.ts"],
  ".novel/leases.json": ["src/lib/novel/control-plane/resource-leases.ts"],
  ".novel/batch-units.json": ["src/lib/novel/control-plane/batch-unit-orchestrator.ts"],
  ".novel/remaster-campaigns.json": ["src/lib/novel/control-plane/remaster-campaign.ts"],
  ".novel/review-ledger.json": ["src/lib/novel/control-plane/review-ledger.ts"],
  ".novel/platform-metrics.json": ["src/lib/novel/review/platform-telemetry-attribution.ts"],
  ".novel/retcon-plans.json": ["src/lib/novel/governance/retcon-workflow.ts"],
  ".novel/editorial-annotations.json": ["src/lib/novel/review/editorial-annotations.ts"],
  ".novel/audit/gate-halt.json": ["src-tauri/src/agent_gate_halt_disk.rs"],
  ".novel/telemetry/main-control-trace.json": ["src/lib/novel/telemetry/main-control-trace.ts"],
  ".novel/telemetry/module-heat.json": ["src/lib/novel/telemetry/module-heat-persist.ts"],
  ".novel/telemetry/pipeline-telemetry.json": ["src/lib/novel/telemetry/pipeline-telemetry.ts"],

  // 子目录按 ID 分片或流水账写入域
  ".novel/asset-library/*.json": ["src/lib/novel/memory/asset-library-store.ts"],
  ".novel/de-ai-batch-drafts/*.json": ["src/lib/novel/de-ai-batch/drafts.ts"],
  ".novel/chapters/*/scenes*.json": ["src/lib/novel/chapter/scene-breakdown.ts"],
  ".novel/chapter-ingest-output/*.json": ["src/lib/novel/chapter/chapter-ingest-snapshot-io.ts"],
  ".novel/sidecars/personas/*.json": ["src/lib/novel/character/persona-sidecar-runner.ts"],
  ".novel/snapshots/*.snapshot.json": ["src/lib/novel/chapter/chapter-ingest-snapshot-io.ts"],
  ".novel/snapshots/history/*/*.snapshot.json": ["src/lib/novel/chapter/chapter-ingest-snapshot-io.ts"],
  ".novel/snapshots/*.meta.json": ["src-tauri/src/mcp_server/writes.rs"],
  ".novel/snapshots/remote-*/manifest.json": ["src-tauri/src/commands/sync_target.rs"],
  ".novel/.conflict-*/manifest.json": ["src-tauri/src/commands/sync_target.rs"],
  ".novel/.rebuild-staging/*/manifest.json": ["src/lib/novel/memory/memory-rebuild-staging.ts"],
  ".novel/branches/*/meta.json": ["src/lib/novel/branches/story-branch-sandbox.ts"],
  ".novel/handoffs/*.json": ["src/lib/mcp/volume-handoff-pack.ts"],
  ".novel/resolutions/**/*.json": ["src-tauri/src/commands/sync_target_decision.rs"],
}

function skipRustStringOrComment(source, i) {
  const ch = source[i]
  const next = source[i + 1]
  if (ch === "/" && next === "/") {
    const end = source.indexOf("\n", i + 2)
    return end === -1 ? source.length : end + 1
  }
  if (ch === "/" && next === "*") {
    let depth = 1
    let j = i + 2
    while (j < source.length && depth > 0) {
      if (source[j] === "/" && source[j + 1] === "*") {
        depth++
        j += 2
      } else if (source[j] === "*" && source[j + 1] === "/") {
        depth--
        j += 2
      } else {
        j++
      }
    }
    return j
  }
  // Rust raw string: r"..." / r#"..."# / br#"..."#
  if (
    (ch === "r" || (ch === "b" && next === "r")) &&
    (source[i + (ch === "b" ? 2 : 1)] === "#" || source[i + (ch === "b" ? 2 : 1)] === '"')
  ) {
    let j = i + (ch === "b" ? 2 : 1)
    let hashes = 0
    while (source[j] === "#") {
      hashes++
      j++
    }
    if (source[j] === '"') {
      j++
      const closing = `"${"#".repeat(hashes)}`
      const end = source.indexOf(closing, j)
      return end === -1 ? source.length : end + closing.length
    }
  }
  if (ch === '"' || (ch === "b" && next === '"')) {
    let j = i + (ch === "b" ? 2 : 1)
    while (j < source.length) {
      if (source[j] === "\\" && j + 1 < source.length) j += 2
      else if (source[j] === '"') return j + 1
      else j++
    }
    return source.length
  }
  // Rust char literal vs lifetime ('a / 'static / '_)
  if (ch === "'") {
    if (next === "\\") {
      const endQuote = source.indexOf("'", i + 2)
      return endQuote !== -1 && endQuote - i <= 12 ? endQuote + 1 : i + 1
    }
    if (source[i + 2] === "'") return i + 3
    return i + 1
  }
  return -1
}

function findMatchingRustClose(source, openIndex, openCh = "{", closeCh = "}") {
  if (source[openIndex] !== openCh) return -1
  let depth = 0
  let i = openIndex
  while (i < source.length) {
    const skipped = skipRustStringOrComment(source, i)
    if (skipped !== -1) {
      i = skipped
      continue
    }
    const ch = source[i]
    if (ch === openCh) depth++
    else if (ch === closeCh) {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return -1
}

/** 剥离 Rust 源码中的 `#[cfg(test)]` 模块与 `#[test]` 函数，避免测试夹具污染写盘审计。 */
export function stripRustCfgTestBlocks(source) {
  let out = source
  const cfgRe = /#\[\s*cfg\s*\([^)]*\btest\b[^)]*\)\s*\]/g
  const preserveNewlines = (s) => s.replace(/[^\n]/g, "")
  while (true) {
    cfgRe.lastIndex = 0
    const m = cfgRe.exec(out)
    if (!m) break
    const braceIdx = out.indexOf("{", m.index + m[0].length)
    const semiIdx = out.indexOf(";", m.index + m[0].length)
    if (semiIdx !== -1 && (braceIdx === -1 || semiIdx < braceIdx)) {
      out = out.slice(0, m.index) + preserveNewlines(out.slice(m.index, semiIdx + 1)) + out.slice(semiIdx + 1)
      continue
    }
    if (braceIdx === -1) {
      out = out.slice(0, m.index) + preserveNewlines(out.slice(m.index))
      break
    }
    const closeIdx = findMatchingRustClose(out, braceIdx, "{", "}")
    if (closeIdx === -1) {
      out = out.slice(0, m.index) + preserveNewlines(out.slice(m.index))
      break
    }
    out = out.slice(0, m.index) + preserveNewlines(out.slice(m.index, closeIdx + 1)) + out.slice(closeIdx + 1)
  }
  return out
}

/** 将路径模板/路径拼接表达式归一化为 `.novel/<subpath>.json` 规范路径（非 `.novel` JSON 返回 null）。 */
export function normalizeNovelJsonTarget(rawTarget) {
  if (!rawTarget || typeof rawTarget !== "string") return null
  let s = rawTarget.replace(/\\/g, "/").trim()
  while (s.includes("${")) {
    const start = s.indexOf("${")
    let depth = 1
    let idx = start + 2
    while (idx < s.length && depth > 0) {
      if (s[idx] === "{") depth++
      else if (s[idx] === "}") depth--
      idx++
    }
    if (depth !== 0) break
    s = `${s.slice(0, start)}*${s.slice(idx)}`
  }
  s = s.replace(/\/+/g, "/").replace(/\*+/g, "*")
  const novelIdx = s.search(/(?:^|\/)\.novel\//)
  if (novelIdx === -1) return null
  let relNovel = s.slice(novelIdx).replace(/^\//, "")
  if (!relNovel.endsWith(".json") || relNovel.endsWith(".jsonl")) return null

  if (/^\.novel\/status\.corrupt-[^/]+\.json$/.test(relNovel)) return ".novel/status.corrupt-*.json"
  if (/^\.novel\/projection-status\.corrupt-[^/]+\.json$/.test(relNovel)) {
    return ".novel/projection-status.corrupt-*.json"
  }
  if (relNovel === ".novel/drafts/incubation-preview.json") {
    return ".novel/drafts/incubation-preview.json"
  }
  if (/^\.novel\/drafts\/[^/]+\.json$/.test(relNovel)) return ".novel/drafts/*.json"
  if (/^\.novel\/asset-library\/[^/]+\.json$/.test(relNovel)) return ".novel/asset-library/*.json"
  if (/^\.novel\/community-summaries\/[^/]+\.json$/.test(relNovel)) {
    return ".novel/community-summaries/*.json"
  }
  if (/^\.novel\/de-ai-batch-drafts\/[^/]+\.json$/.test(relNovel)) {
    return ".novel/de-ai-batch-drafts/*.json"
  }
  if (/^\.novel\/book-optimization-drafts\/[^/]+\.json$/.test(relNovel)) {
    return ".novel/book-optimization-drafts/*.json"
  }
  if (/^\.novel\/chapters\/[^/]+\/scenes[^/]*\.json$/.test(relNovel)) {
    return ".novel/chapters/*/scenes*.json"
  }
  if (/^\.novel\/chapter-ingest-output\/[^/]+\.json$/.test(relNovel)) {
    return ".novel/chapter-ingest-output/*.json"
  }
  if (/^\.novel\/sidecars\/personas\/[^/]+\.json$/.test(relNovel)) {
    return ".novel/sidecars/personas/*.json"
  }
  if (/^\.novel\/snapshots\/history\/[^/]+\/[^/]+\.snapshot\.json$/.test(relNovel)) {
    return ".novel/snapshots/history/*/*.snapshot.json"
  }
  if (/^\.novel\/snapshots\/[^/]+\.snapshot\.json$/.test(relNovel)) {
    return ".novel/snapshots/*.snapshot.json"
  }
  if (/^\.novel\/snapshots\/[^/]+\.meta\.json$/.test(relNovel)) {
    return ".novel/snapshots/*.meta.json"
  }
  if (/^\.novel\/snapshots\/remote-[^/]+\/manifest\.json$/.test(relNovel)) {
    return ".novel/snapshots/remote-*/manifest.json"
  }
  if (/^\.novel\/\.conflict-[^/]+\/manifest\.json$/.test(relNovel)) {
    return ".novel/.conflict-*/manifest.json"
  }
  if (/^\.novel\/resolutions\/.+\.json$/.test(relNovel)) {
    return ".novel/resolutions/**/*.json"
  }
  if (relNovel === ".novel/*.json") return ".novel/*.json"
  return relNovel
}

function unquoteSimpleLiteral(expr) {
  const t = expr.trim()
  if (
    t.length >= 2 &&
    ((t[0] === '"' && t[t.length - 1] === '"') ||
      (t[0] === "'" && t[t.length - 1] === "'") ||
      (t[0] === "`" && t[t.length - 1] === "`"))
  ) {
    return t.slice(1, -1)
  }
  return null
}

/** 掩码字符串、模板静态片段与正则字面量为等长空白（保留 `\n` 与 `${...}` 内部表达式，下标与 `stripped` 1:1 对齐）。 */
function maskTsLiteralsPreservingOffsets(stripped) {
  if (!/["'`/]/.test(stripped)) return stripped
  const chunks = []
  let i = 0
  let plainStart = 0
  let prevChar = ""
  let prevWord = ""
  const templateBraceStack = []

  const flushPlain = (endIdx) => {
    if (endIdx > plainStart) chunks.push(stripped.slice(plainStart, endIdx))
  }
  const pushBlank = (startIdx, endIdx) => {
    if (endIdx > startIdx) chunks.push(stripped.slice(startIdx, endIdx).replace(/[^\n]/g, " "))
  }

  while (i < stripped.length) {
    const ch = stripped[i]
    const next = stripped[i + 1]

    if (ch === "/" && next !== "/" && next !== "*" && canStartRegex(prevChar, prevWord)) {
      const end = skipRegexLiteral(stripped, i)
      if (end > i) {
        flushPlain(i)
        pushBlank(i, end)
        prevChar = "/"
        prevWord = ""
        i = end
        plainStart = end
        continue
      }
    }

    if (ch === '"' || ch === "'") {
      const end = skipQuotedString(stripped, i)
      flushPlain(i)
      pushBlank(i, end)
      prevChar = ch
      prevWord = ""
      i = end
      plainStart = end
      continue
    }

    if (ch === "`") {
      flushPlain(i)
      const tmplStart = i
      i += 1
      let hitInterp = false
      while (i < stripped.length) {
        const c = stripped[i]
        if (c === "\\" && i + 1 < stripped.length) {
          i += 2
          continue
        }
        if (c === "$" && stripped[i + 1] === "{") {
          pushBlank(tmplStart, i)
          chunks.push("${")
          i += 2
          plainStart = i
          templateBraceStack.push(0)
          prevChar = "{"
          prevWord = ""
          hitInterp = true
          break
        }
        i += 1
        if (c === "`") {
          pushBlank(tmplStart, i)
          plainStart = i
          prevChar = "`"
          prevWord = ""
          hitInterp = true
          break
        }
      }
      if (!hitInterp) {
        pushBlank(tmplStart, i)
        plainStart = i
      }
      continue
    }

    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1] += 1
      } else if (ch === "}") {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop()
          flushPlain(i)
          const segStart = i
          i += 1
          let hitNext = false
          while (i < stripped.length) {
            const c = stripped[i]
            if (c === "\\" && i + 1 < stripped.length) {
              i += 2
              continue
            }
            if (c === "$" && stripped[i + 1] === "{") {
              pushBlank(segStart, i)
              chunks.push("${")
              i += 2
              plainStart = i
              templateBraceStack.push(0)
              prevChar = "{"
              prevWord = ""
              hitNext = true
              break
            }
            i += 1
            if (c === "`") {
              pushBlank(segStart, i)
              plainStart = i
              prevChar = "`"
              prevWord = ""
              hitNext = true
              break
            }
          }
          if (!hitNext) {
            pushBlank(segStart, i)
            plainStart = i
          }
          continue
        }
        templateBraceStack[templateBraceStack.length - 1] -= 1
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1
      while (end < stripped.length && /[A-Za-z0-9_$]/.test(stripped[end])) end += 1
      prevWord = stripped.slice(i, end)
      prevChar = prevWord[prevWord.length - 1]
      i = end
      continue
    }

    if (!/\s/.test(ch)) {
      prevChar = ch
      prevWord = ""
    }
    i += 1
  }
  flushPlain(stripped.length)
  return chunks.join("")
}

function replaceSpansWithSpacesPreservingNewlines(code, rawSpans) {
  if (!rawSpans || rawSpans.length === 0) return code
  const spans = [...rawSpans].sort((a, b) => a[0] - b[0])
  const chunks = []
  let cursor = 0
  for (const [start, end] of spans) {
    const s = Math.max(cursor, start)
    if (s >= end) continue
    if (s > cursor) chunks.push(code.slice(cursor, s))
    chunks.push(code.slice(s, end).replace(/[^\n]/g, " "))
    cursor = end
  }
  if (cursor < code.length) chunks.push(code.slice(cursor))
  return chunks.join("")
}

/** 剥离 TS `interface` 与 `type` 声明块，单趟空白替换以保持行列号不变。 */
function stripTsInterfaceAndTypeBlocks(code) {
  if (!/\b(?:interface|type)\b/.test(code)) return code
  const masked = maskTsLiteralsPreservingOffsets(code)
  const spans = []

  const ifaceRe = /\b(?:export\s+)?interface\s+[A-Za-z_$][A-Za-z0-9_$]*/g
  let m
  while ((m = ifaceRe.exec(masked)) !== null) {
    let idx = skipWsAndComments(masked, m.index + m[0].length)
    if (masked[idx] === "<") {
      const afterGeneric = skipBalancedAngleBrackets(masked, idx)
      if (afterGeneric !== -1) idx = skipWsAndComments(masked, afterGeneric)
    }
    let braceIdx = -1
    let pDepth = 0
    while (idx < masked.length) {
      const ch = masked[idx]
      if (ch === "<") {
        const after = skipBalancedAngleBrackets(masked, idx)
        if (after !== -1) {
          idx = after
          continue
        }
      } else if (ch === "(") pDepth += 1
      else if (ch === ")") pDepth = Math.max(0, pDepth - 1)
      else if (ch === "{" && pDepth === 0) {
        braceIdx = idx
        break
      } else if (ch === ";" && pDepth === 0) {
        break
      }
      idx += 1
    }
    if (braceIdx === -1) {
      const end = Math.min(code.length, idx + 1)
      spans.push([m.index, end])
      ifaceRe.lastIndex = end
      continue
    }
    const closeIdx = findMatchingClose(code, braceIdx, "{", "}")
    if (closeIdx === -1) {
      spans.push([m.index, code.length])
      break
    }
    spans.push([m.index, closeIdx + 1])
    ifaceRe.lastIndex = closeIdx + 1
  }

  const typeRe = /\b(?:export\s+)?type\s+[A-Za-z_$][A-Za-z0-9_$]*/g
  while ((m = typeRe.exec(masked)) !== null) {
    let idx = skipWsAndComments(masked, m.index + m[0].length)
    if (masked[idx] === "<") {
      const afterGeneric = skipBalancedAngleBrackets(masked, idx)
      if (afterGeneric !== -1) idx = skipWsAndComments(masked, afterGeneric)
    }
    if (masked[idx] !== "=" || masked[idx + 1] === ">") continue
    idx = skipWsAndComments(masked, idx + 1)
    let pDepth = 0
    let bDepth = 0
    while (idx < masked.length) {
      const ch = masked[idx]
      if (ch === "<" && masked[idx - 1] !== "=") {
        const after = skipBalancedAngleBrackets(masked, idx)
        if (after !== -1) {
          idx = after
          continue
        }
      } else if (ch === "(") pDepth += 1
      else if (ch === ")") pDepth = Math.max(0, pDepth - 1)
      else if (ch === "[") bDepth += 1
      else if (ch === "]") bDepth = Math.max(0, bDepth - 1)
      else if (ch === "{" && pDepth === 0 && bDepth === 0) {
        const closeIdx = findMatchingClose(code, idx, "{", "}")
        if (closeIdx === -1) {
          spans.push([m.index, code.length])
          typeRe.lastIndex = code.length
          break
        }
        const afterBrace = skipWsAndComments(masked, closeIdx + 1)
        if (masked[afterBrace] !== "&" && masked[afterBrace] !== "|") {
          spans.push([m.index, closeIdx + 1])
          typeRe.lastIndex = closeIdx + 1
          break
        }
        idx = closeIdx + 1
        continue
      } else if (ch === ";" && pDepth === 0 && bDepth === 0) {
        spans.push([m.index, idx + 1])
        typeRe.lastIndex = idx + 1
        break
      } else if (ch === "\n" && pDepth === 0 && bDepth === 0) {
        const nextIdx = skipWsAndComments(masked, idx + 1)
        const nextWord = masked.slice(nextIdx).match(/^([A-Za-z_$][A-Za-z0-9_$]*)/)?.[1] ?? ""
        if (
          masked[nextIdx] !== "&" &&
          masked[nextIdx] !== "|" &&
          nextWord &&
          /^(?:export|import|const|let|var|function|async|type|interface|class|if|return)$/.test(nextWord)
        ) {
          spans.push([m.index, idx])
          typeRe.lastIndex = idx
          break
        }
      }
      idx += 1
    }
  }

  return replaceSpansWithSpacesPreservingNewlines(code, spans)
}

/** 从变量名之后扫描 `: TypeAnnotation =` 并返回顶层赋值 `=` 的下标（未找到返回 -1）。 */
function findTopLevelAssignEq(stripped, startIdx) {
  let i = skipWsAndComments(stripped, startIdx)
  if (stripped[i] === "=" && stripped[i + 1] !== ">" && stripped[i + 1] !== "=") return i
  if (stripped[i] !== ":") return -1
  i += 1
  let dParen = 0
  let dBracket = 0
  let dBrace = 0
  let dAngle = 0
  while (i < stripped.length) {
    const ch = stripped[i]
    const next = stripped[i + 1]
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(stripped, i)
      continue
    }
    if (ch === "`") {
      i = skipTemplateLiteral(stripped, i)
      continue
    }
    if (ch === "=" && next === ">") {
      i += 2
      continue
    }
    if (ch === "<" && next !== "=") dAngle += 1
    else if (ch === ">" && stripped[i - 1] !== "=") dAngle = Math.max(0, dAngle - 1)
    else if (ch === "(") dParen += 1
    else if (ch === ")") dParen = Math.max(0, dParen - 1)
    else if (ch === "[") dBracket += 1
    else if (ch === "]") dBracket = Math.max(0, dBracket - 1)
    else if (ch === "{") dBrace += 1
    else if (ch === "}") dBrace = Math.max(0, dBrace - 1)
    else if (
      ch === "=" &&
      next !== "=" &&
      next !== ">" &&
      stripped[i - 1] !== "!" &&
      stripped[i - 1] !== "<" &&
      stripped[i - 1] !== ">" &&
      dParen === 0 &&
      dBracket === 0 &&
      dBrace === 0 &&
      dAngle === 0
    ) {
      return i
    } else if (ch === ";" && dParen === 0 && dBracket === 0 && dBrace === 0 && dAngle === 0) {
      return -1
    }
    i += 1
  }
  return -1
}

/** 扫描并提取表达式结尾下标（用于无花括号箭头函数体或 `return` 表达式）。 */
function scanTsExprEnd(source, exprStart) {
  let i = exprStart
  let dParen = 0
  let dBracket = 0
  let dBrace = 0
  let prevChar = ""
  let prevWord = ""
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === "/" && next !== "/" && next !== "*" && canStartRegex(prevChar, prevWord)) {
      const end = skipRegexLiteral(source, i)
      if (end > i) {
        prevChar = "/"
        prevWord = ""
        i = end
        continue
      }
    }
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(source, i)
      prevChar = ch
      prevWord = ""
      continue
    }
    if (ch === "`") {
      i = skipTemplateLiteral(source, i)
      prevChar = "`"
      prevWord = ""
      continue
    }
    if (ch === "(") dParen += 1
    else if (ch === ")") {
      if (dParen === 0 && dBracket === 0 && dBrace === 0) return i
      dParen -= 1
    } else if (ch === "[") dBracket += 1
    else if (ch === "]") {
      if (dBracket === 0 && dParen === 0 && dBrace === 0) return i
      dBracket -= 1
    } else if (ch === "{") dBrace += 1
    else if (ch === "}") {
      if (dBrace === 0 && dParen === 0 && dBracket === 0) return i
      dBrace -= 1
    } else if (dParen === 0 && dBracket === 0 && dBrace === 0) {
      if (ch === ";" || ch === ",") return i
      if (ch === "\n") {
        const nextIdx = skipWsAndComments(source, i + 1)
        const nextSlice = source.slice(nextIdx)
        const contNext = /^(?:\?\.|[.?:+]|\|\||&&|\?\?)/.test(nextSlice)
        const prevSlice = source.slice(exprStart, i).trimEnd()
        const contPrev = /(?:[+?:]|&&|\|\||\?\?)$/.test(prevSlice)
        if (!contNext && !contPrev) return i
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1
      while (end < source.length && /[A-Za-z0-9_$]/.test(source[end])) end += 1
      prevWord = source.slice(i, end)
      prevChar = prevWord[prevWord.length - 1]
      i = end
      continue
    }
    if (!/\s/.test(ch)) {
      prevChar = ch
      prevWord = ""
    }
    i += 1
  }
  return source.length
}

/** 提取函数体内所有顶层 `return` 表达式（支持多行 `return (\n...\n)`，跳过嵌套回调参数）。 */
function extractReturnExpressions(body) {
  const masked = maskTsLiteralsPreservingOffsets(body)
  const rets = []
  let dParen = 0
  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i]
    if (ch === "(") {
      dParen += 1
      continue
    }
    if (ch === ")") {
      dParen = Math.max(0, dParen - 1)
      continue
    }
    if (dParen === 0 && ch === "r" && masked.slice(i, i + 6) === "return") {
      const prev = i > 0 ? masked[i - 1] : ""
      const next = masked[i + 6] ?? ""
      if (!/[A-Za-z0-9_$.]/.test(prev) && !/[A-Za-z0-9_$]/.test(next)) {
        const exprStart = skipWsAndComments(body, i + 6)
        if (exprStart < body.length && body[exprStart] !== ";" && body[exprStart] !== "}") {
          const exprEnd = scanTsExprEnd(body, exprStart)
          const raw = body.slice(exprStart, exprEnd).trim()
          if (raw) rets.push(raw)
          i = exprEnd
          continue
        }
      }
    }
  }
  return rets
}

/** 在跳过可选返回类型 `: ...` 后查找箭头 `=>` 或函数体 `{`。 */
function findFunctionArrowOrBody(stripped, afterCloseParen) {
  let i = skipWsAndComments(stripped, afterCloseParen)
  if (stripped[i] === "=" && stripped[i + 1] === ">") return { kind: "arrow", idx: i }
  if (stripped[i] === "{") return { kind: "brace", idx: i }
  if (stripped[i] !== ":") return null
  i += 1
  let dParen = 0
  let dBracket = 0
  let dBrace = 0
  let dAngle = 0
  while (i < stripped.length) {
    const ch = stripped[i]
    const next = stripped[i + 1]
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(stripped, i)
      continue
    }
    if (ch === "`") {
      i = skipTemplateLiteral(stripped, i)
      continue
    }
    if (ch === "=" && next === ">") {
      if (dParen === 0 && dBracket === 0 && dBrace === 0 && dAngle === 0) {
        return { kind: "arrow", idx: i }
      }
      i += 2
      continue
    }
    if (ch === "<" && next !== "=") dAngle += 1
    else if (ch === ">" && stripped[i - 1] !== "=") dAngle = Math.max(0, dAngle - 1)
    else if (ch === "(") dParen += 1
    else if (ch === ")") dParen = Math.max(0, dParen - 1)
    else if (ch === "[") dBracket += 1
    else if (ch === "]") dBracket = Math.max(0, dBracket - 1)
    else if (ch === "{") {
      if (dParen === 0 && dBracket === 0 && dBrace === 0 && dAngle === 0) {
        const close = findMatchingClose(stripped, i, "{", "}")
        if (close === -1) return null
        const after = skipWsAndComments(stripped, close + 1)
        if (stripped[after] === "{") return { kind: "brace", idx: after }
        if (stripped[after] === "=" && stripped[after + 1] === ">") return { kind: "arrow", idx: after }
        if (stripped[after] === "&" || stripped[after] === "|") {
          i = after + 1
          continue
        }
        return { kind: "brace", idx: i }
      }
      dBrace += 1
    } else if (ch === "}") {
      dBrace = Math.max(0, dBrace - 1)
    } else if ((ch === ";" || ch === "\n") && dParen === 0 && dBracket === 0 && dBrace === 0 && dAngle === 0) {
      if (ch === ";") return null
    }
    i += 1
  }
  return null
}

function parseTsParamList(rawParams) {
  return splitTopLevelCommas(rawParams)
    .map((p) => p.replace(/^\.{3}/, "").replace(/\s*(?:\?|:|=)[\s\S]*$/, "").trim())
    .filter((p) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(p))
}

function parseTsFunctionBodies(stripped) {
  const fns = new Map()
  const masked = maskTsLiteralsPreservingOffsets(stripped)

  const recordFn = (fnName, start, bodyStart, end, params, rets, body, isExported) => {
    const existing = fns.get(fnName)
    if (existing && existing.isExported && !isExported) return
    fns.set(fnName, {
      name: fnName,
      start,
      bodyStart,
      end,
      params,
      rets,
      body,
      isExported,
    })
  }

  // 1) 具名 function 声明（支持泛型 `<...>` 与跨行返回类型）
  const fnRe = /\b(export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*/g
  for (const m of masked.matchAll(fnRe)) {
    const isExported = Boolean(m[1])
    const fnName = m[2]
    let cursor = skipWsAndComments(stripped, m.index + m[0].length)
    if (stripped[cursor] === "<") {
      const afterGeneric = skipBalancedAngleBrackets(stripped, cursor)
      if (afterGeneric === -1) continue
      cursor = skipWsAndComments(stripped, afterGeneric)
    }
    if (stripped[cursor] !== "(") continue
    const openParen = cursor
    const closeParen = findMatchingClose(stripped, openParen, "(", ")")
    if (closeParen === -1) continue
    const loc = findFunctionArrowOrBody(stripped, closeParen + 1)
    if (!loc || loc.kind !== "brace") continue
    const closeBrace = findMatchingClose(stripped, loc.idx, "{", "}")
    if (closeBrace === -1) continue
    const params = parseTsParamList(stripped.slice(openParen + 1, closeParen))
    const body = stripped.slice(loc.idx + 1, closeBrace)
    recordFn(fnName, m.index, loc.idx, closeBrace, params, extractReturnExpressions(body), body, isExported)
  }

  // 2) const/let/var 箭头函数与函数表达式包装（含表达式体）
  const varFnRe = /\b(export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g
  for (const m of masked.matchAll(varFnRe)) {
    const isExported = Boolean(m[1])
    const fnName = m[2]
    const eqIdx = findTopLevelAssignEq(stripped, m.index + m[0].length)
    if (eqIdx === -1) continue
    let rhsStart = skipWsAndComments(stripped, eqIdx + 1)
    if (stripped.slice(rhsStart).startsWith("async") && /\s/.test(stripped[rhsStart + 5] ?? "")) {
      rhsStart = skipWsAndComments(stripped, rhsStart + 5)
    }

    // 2a) `[async] function [optName][<...>](params) { ... }`
    if (stripped.slice(rhsStart).startsWith("function") && !/[A-Za-z0-9_$]/.test(stripped[rhsStart + 8] ?? "")) {
      let cursor = skipWsAndComments(stripped, rhsStart + 8)
      const optName = stripped.slice(cursor).match(/^[A-Za-z_$][A-Za-z0-9_$]*/)
      if (optName) cursor = skipWsAndComments(stripped, cursor + optName[0].length)
      if (stripped[cursor] === "<") {
        const afterGeneric = skipBalancedAngleBrackets(stripped, cursor)
        if (afterGeneric === -1) continue
        cursor = skipWsAndComments(stripped, afterGeneric)
      }
      if (stripped[cursor] !== "(") continue
      const closeParen = findMatchingClose(stripped, cursor, "(", ")")
      if (closeParen === -1) continue
      const loc = findFunctionArrowOrBody(stripped, closeParen + 1)
      if (!loc || loc.kind !== "brace") continue
      const closeBrace = findMatchingClose(stripped, loc.idx, "{", "}")
      if (closeBrace === -1) continue
      const params = parseTsParamList(stripped.slice(cursor + 1, closeParen))
      const body = stripped.slice(loc.idx + 1, closeBrace)
      recordFn(fnName, m.index, loc.idx, closeBrace, params, extractReturnExpressions(body), body, isExported)
      continue
    }

    // 2b) `[async] [<...>](params)[: ret] => ...` 或 `[async] param => ...`
    let params = null
    let afterParamsIdx = -1
    let cursor = rhsStart
    if (stripped[cursor] === "<") {
      const afterGeneric = skipBalancedAngleBrackets(stripped, cursor)
      if (afterGeneric === -1) continue
      cursor = skipWsAndComments(stripped, afterGeneric)
    }
    if (stripped[cursor] === "(") {
      const closeParen = findMatchingClose(stripped, cursor, "(", ")")
      if (closeParen === -1) continue
      params = parseTsParamList(stripped.slice(cursor + 1, closeParen))
      afterParamsIdx = closeParen + 1
    } else {
      const singleParam = stripped.slice(cursor).match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*=>/)
      if (singleParam) {
        params = [singleParam[1]]
        afterParamsIdx = cursor + singleParam[1].length
      }
    }
    if (!params || afterParamsIdx === -1) continue
    const loc = findFunctionArrowOrBody(stripped, afterParamsIdx)
    if (!loc || loc.kind !== "arrow") continue

    const arrowBodyStart = skipWsAndComments(stripped, loc.idx + 2)
    if (stripped[arrowBodyStart] === "{") {
      const closeBrace = findMatchingClose(stripped, arrowBodyStart, "{", "}")
      if (closeBrace === -1) continue
      const body = stripped.slice(arrowBodyStart + 1, closeBrace)
      recordFn(fnName, m.index, arrowBodyStart, closeBrace, params, extractReturnExpressions(body), body, isExported)
    } else {
      const exprEnd = scanTsExprEnd(stripped, arrowBodyStart)
      const body = stripped.slice(arrowBodyStart, exprEnd).trim()
      if (!body) continue
      recordFn(fnName, m.index, arrowBodyStart, exprEnd, params, [body], body, isExported)
    }
  }

  return fns
}

function buildTsScopedBindings(stripped, fns, importedConstants = new Map()) {
  const bindings = new Map() // name -> Array<{ pos, expr, fnStart, fnEnd }>
  for (const [k, v] of importedConstants.entries()) {
    bindings.set(k, [{ pos: -1, expr: JSON.stringify(v), fnStart: -1, fnEnd: Infinity }])
  }

  const fnRanges = [...fns.values()].map((f) => [f.bodyStart, f.end])
  const enclosingRange = (pos) => {
    let best = [-1, Infinity]
    for (const [s, e] of fnRanges) {
      if (pos >= s && pos <= e && e - s < best[1] - best[0]) best = [s, e]
    }
    return best
  }

  const masked = maskTsLiteralsPreservingOffsets(stripped)
  const declRe = /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g
  for (const m of masked.matchAll(declRe)) {
    const name = m[1]
    if (fns.has(name)) continue
    const eqIdx = findTopLevelAssignEq(stripped, m.index + m[0].length)
    if (eqIdx === -1) continue
    const rhsStart = skipWsAndComments(stripped, eqIdx + 1)
    const rhsEnd = scanTsExprEnd(stripped, rhsStart)
    const rhs = stripped.slice(rhsStart, rhsEnd).trim()
    if (!rhs || rhs.startsWith("{") || /^(?:async\s+)?function\b/.test(rhs)) continue
    const [fnStart, fnEnd] = enclosingRange(m.index)
    const list = bindings.get(name) ?? []
    list.push({ pos: m.index, expr: rhs, fnStart, fnEnd })
    bindings.set(name, list)
  }
  return bindings
}

function resolveTsBinding(name, pos, ctx, paramEnv = new Map(), depth = 0, resolving = new Set()) {
  if (paramEnv.has(name)) return paramEnv.get(name)
  const guardKey = `${ctx.file ?? "<mem>"}::${name}`
  if (resolving.has(guardKey) || depth > 14) return ["*"]
  const candidates = ctx.bindings.get(name)
  if (!candidates || candidates.length === 0) return ["*"]

  let bestLocal = null
  let bestTop = null
  for (const b of candidates) {
    if (b.fnStart === -1) {
      if (b.pos <= pos || pos === -1) bestTop = b
    } else if (pos >= b.fnStart && pos <= b.fnEnd && b.pos <= pos) {
      if (!bestLocal || b.pos > bestLocal.pos) bestLocal = b
    }
  }
  const chosen = bestLocal ?? bestTop
  if (!chosen) return ["*"]
  const nextResolving = new Set(resolving)
  nextResolving.add(guardKey)
  return evalTsPathExpr(chosen.expr, chosen.pos, ctx, new Map(), depth + 1, nextResolving)
}

function combineCartesianPathParts(partLists) {
  let results = [""]
  for (const rawChoices of partLists) {
    const choices = rawChoices.length > 0 ? [...new Set(rawChoices)].slice(0, 6) : ["*"]
    results = results.flatMap((prefix) => choices.map((c) => prefix + c)).slice(0, 16)
  }
  return [...new Set(results)]
}

function evalTsPathExpr(expr, pos, ctx, paramEnv = new Map(), depth = 0, resolving = new Set()) {
  if (!expr || depth > 14) return []
  let cleaned = unwrapOuterParens(expr.trim())
    .replace(/\s+as\s+(?:string|const)\s*$/, "")
    .replace(/!+$/, "")
    .trim()
  cleaned = unwrapOuterParens(cleaned)
  if (!cleaned) return []

  const cond = splitTopLevelConditional(cleaned)
  if (cond) {
    const left = evalTsPathExpr(cond.whenTrue, pos, ctx, paramEnv, depth + 1, resolving)
    const right = evalTsPathExpr(cond.whenFalse, pos, ctx, paramEnv, depth + 1, resolving)
    return [...new Set([...left, ...right])].slice(0, 16)
  }

  const lit = unquoteSimpleLiteral(cleaned)
  if (lit !== null) {
    if (!cleaned.startsWith("`") || !lit.includes("${")) return [lit]
    const partLists = []
    let plain = ""
    let i = 0
    while (i < lit.length) {
      if (lit[i] === "$" && lit[i + 1] === "{") {
        if (plain) {
          partLists.push([plain])
          plain = ""
        }
        let d = 1
        let j = i + 2
        while (j < lit.length && d > 0) {
          if (lit[j] === "{") d++
          else if (lit[j] === "}") d--
          j++
        }
        const inner = lit.slice(i + 2, j - 1).trim()
        const resolved = evalTsPathExpr(inner, pos, ctx, paramEnv, depth + 1, resolving)
        partLists.push(resolved.length > 0 ? resolved : ["*"])
        i = j
      } else {
        plain += lit[i]
        i++
      }
    }
    if (plain) partLists.push([plain])
    return combineCartesianPathParts(partLists)
  }

  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(cleaned)) {
    return resolveTsBinding(cleaned, pos, ctx, paramEnv, depth, resolving)
  }

  const joinMatch = cleaned.match(/^(?:(?:[A-Za-z_$][\w$]*\.)*(?:posix\.)?join|joinPath|join)\s*\(/)
  if (joinMatch && cleaned.endsWith(")")) {
    const openIdx = cleaned.indexOf("(", joinMatch[0].length - 1)
    const closeIdx = findMatchingClose(cleaned, openIdx, "(", ")")
    if (closeIdx === cleaned.length - 1) {
      const rawArgs = splitTopLevelCommas(cleaned.slice(openIdx + 1, closeIdx)).filter((a) => a.trim())
      const receiver = joinMatch[0].split(".")[0]
      if (rawArgs.length >= 2 || /^(?:path|join|joinPath)/.test(receiver)) {
        const segLists = rawArgs.map((arg) => {
          const vals = evalTsPathExpr(arg, pos, ctx, paramEnv, depth + 1, resolving)
          return vals.length > 0 ? vals : ["*"]
        })
        let results = [""]
        for (const rawChoices of segLists) {
          const choices = [...new Set(rawChoices)].slice(0, 6)
          results = results
            .flatMap((prefix) =>
              choices.map((seg) => {
                if (!prefix) return seg
                return `${prefix.replace(/\/+$/, "")}/${seg.replace(/^\/+/, "")}`
              }),
            )
            .slice(0, 16)
        }
        return [...new Set(results)]
      }
    }
  }

  const callMatch = cleaned.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/)
  if (callMatch && cleaned.endsWith(")")) {
    const closeIdx = findMatchingClose(cleaned, callMatch[0].length - 1, "(", ")")
    if (closeIdx === cleaned.length - 1) {
      const fnName = callMatch[1]
      const fn = ctx.fns.get(fnName)
      if (!fn || fn.rets.length === 0) return []
      const rawArgs = splitTopLevelCommas(cleaned.slice(callMatch[0].length, closeIdx))
      const nextEnv = new Map()
      fn.params.forEach((p, idx) => {
        const argExpr = rawArgs[idx]
        if (argExpr) {
          const vals = evalTsPathExpr(argExpr, pos, ctx, paramEnv, depth + 1, resolving)
          nextEnv.set(p, vals.length > 0 ? vals : ["*"])
        } else {
          nextEnv.set(p, ["*"])
        }
      })
      return [
        ...new Set(
          fn.rets.flatMap((ret) => evalTsPathExpr(ret, fn.end, fn.moduleCtx ?? ctx, nextEnv, depth + 1, resolving)),
        ),
      ].slice(0, 16)
    }
  }

  const replaceMatch = cleaned.match(
    /^([A-Za-z_$][A-Za-z0-9_$]*)\.replace\s*\(\s*\/\\\.json\$\/\s*,\s*([\s\S]+)\)$/,
  )
  if (replaceMatch) {
    const bases = evalTsPathExpr(replaceMatch[1], pos, ctx, paramEnv, depth + 1, resolving)
    const replacements = evalTsPathExpr(replaceMatch[2], pos, ctx, paramEnv, depth + 1, resolving)
    const results = []
    for (const base of bases) {
      for (const rep of replacements) {
        if (base.endsWith(".json")) results.push(base.replace(/\.json$/, rep))
      }
    }
    return results
  }

  if (cleaned.includes("+")) {
    const parts = []
    let cur = ""
    let q = null
    let par = 0
    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i]
      if (q) {
        cur += ch
        if (ch === "\\" && i + 1 < cleaned.length) cur += cleaned[++i]
        else if (ch === q) q = null
      } else if (ch === '"' || ch === "'" || ch === "`") {
        q = ch
        cur += ch
      } else if (ch === "(" || ch === "[" || ch === "{") {
        par++
        cur += ch
      } else if (ch === ")" || ch === "]" || ch === "}") {
        par--
        cur += ch
      } else if (ch === "+" && par === 0) {
        parts.push(cur)
        cur = ""
      } else {
        cur += ch
      }
    }
    parts.push(cur)
    if (parts.length > 1) {
      const partLists = parts.map((p) => {
        const vals = evalTsPathExpr(p, pos, ctx, paramEnv, depth + 1, resolving)
        return vals.length > 0 ? vals : ["*"]
      })
      return combineCartesianPathParts(partLists)
    }
  }

  return []
}

function lineNumberAt(text, index) {
  let line = 1
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === "\n") line++
  }
  return line
}

function extractTsCallArgList(code, openParenIdx) {
  const closeIdx = findMatchingClose(code, openParenIdx, "(", ")")
  if (closeIdx === -1) return null
  return { args: splitTopLevelCommas(code.slice(openParenIdx + 1, closeIdx)), closeIdx }
}

const PATH_FNS_META_SYM = Symbol("novelPathFnsMeta")

function resolveTsModulePath(fromFile, spec, entryByFile) {
  if (!entryByFile || !spec) return null
  const normalizedSpec = spec.replace(/\\/g, "/")
  let base = null
  if (normalizedSpec.startsWith("@/")) {
    base = `src/${normalizedSpec.slice(2)}`
  } else if (normalizedSpec.startsWith("./") || normalizedSpec.startsWith("../")) {
    const normalizedFrom = String(fromFile ?? "").replace(/\\/g, "/")
    const parts = normalizedFrom.includes("/") ? normalizedFrom.split("/").slice(0, -1) : []
    for (const seg of normalizedSpec.split("/")) {
      if (!seg || seg === ".") continue
      if (seg === "..") parts.pop()
      else parts.push(seg)
    }
    base = parts.join("/")
  } else {
    return null
  }

  const strippedExt = base.replace(/\.(?:tsx?|mts|cts|mjs|js)$/, "")
  for (const candidate of [
    base,
    `${strippedExt}.ts`,
    `${strippedExt}.tsx`,
    `${strippedExt}.mts`,
    `${strippedExt}.cts`,
    `${strippedExt}/index.ts`,
    `${strippedExt}/index.tsx`,
    `${strippedExt}/index.mts`,
    `${strippedExt}/index.cts`,
  ]) {
    if (entryByFile.has(candidate)) return candidate
  }
  return null
}

function parseTsNamedSpecs(rawSpecBlock) {
  const specs = []
  for (const rawSpec of rawSpecBlock.split(",")) {
    const cleaned = rawSpec.trim()
    if (!cleaned || /^type\s+/.test(cleaned)) continue
    const parts = cleaned.split(/\s+as\s+/)
    const orig = parts[0]?.trim()
    const alias = (parts[1] ?? orig)?.trim()
    if (orig && alias) specs.push({ orig, alias })
  }
  return specs
}

const TS_DIRECT_WRITE_METHODS = [
  "writeFileAtomic",
  "writeFilesAtomic",
  "writeFileSync",
  "writeTextFile",
  "writeText",
  "writeFile",
  "copyFile",
]

function scanCreateAtomicJsonStoreCalls(runtimeCode, maskedRuntime) {
  const calls = []
  const re = /\bcreateAtomicJsonStore\b/g
  for (const m of maskedRuntime.matchAll(re)) {
    const prefix = maskedRuntime.slice(Math.max(0, m.index - 32), m.index)
    if (/\b(?:function|async\s+function|import|type|interface)\s*$/.test(prefix)) continue
    let cursor = skipWsAndComments(runtimeCode, m.index + m[0].length)
    if (runtimeCode[cursor] === ":") continue
    if (runtimeCode[cursor] === "<") {
      const afterGeneric = skipBalancedAngleBrackets(runtimeCode, cursor)
      if (afterGeneric === -1) continue
      cursor = skipWsAndComments(runtimeCode, afterGeneric)
    }
    if (runtimeCode[cursor] !== "(") continue
    const call = extractTsCallArgList(runtimeCode, cursor)
    if (!call) continue
    const afterParen = skipWsAndComments(runtimeCode, call.closeIdx + 1)
    if (runtimeCode[afterParen] === "{") continue
    calls.push({ index: m.index, call })
  }
  return calls
}

function isClipboardWriteTextCall(prefix, fnName, call) {
  if (fnName !== "writeText") return false
  if (/\bclipboard\s*\??\.\s*$/.test(prefix)) return true
  return call.args.length < 2
}

function collectModuleImportsAndReexports(runtimeCode, masked) {
  const imports = []
  const namedReexports = []
  const starReexports = []
  const localReexports = []

  for (const m of runtimeCode.matchAll(/\bimport\s+\{([^}]+)\}\s*from\s*["']([^"']+)["']/g)) {
    if (masked[m.index] === " ") continue
    const specs = parseTsNamedSpecs(m[1])
    if (specs.length > 0) imports.push({ specs, fromSpec: m[2] })
  }
  for (const m of runtimeCode.matchAll(/\bexport\s+\{([^}]+)\}(?:\s*from\s*["']([^"']+)["'])?/g)) {
    if (masked[m.index] === " ") continue
    const specs = parseTsNamedSpecs(m[1])
    if (specs.length === 0) continue
    if (m[2]) namedReexports.push({ specs, fromSpec: m[2] })
    else localReexports.push(...specs)
  }
  for (const m of runtimeCode.matchAll(/\bexport\s+\*\s+from\s+["']([^"']+)["']/g)) {
    if (masked[m.index] === " ") continue
    starReexports.push(m[1])
  }

  return { imports, namedReexports, starReexports, localReexports }
}

/**
 * 从单个 TS/TSX 文件源码提取真实落盘原语写入 `.novel/<subpath>.json` 的目标路径。
 * 忽略注释、preview/提示字符串、读操作以及非 `.json`（如 `.jsonl`/`.md`）写操作。
 */
export function parseNovelJsonWriteTargetsFromTsSource(
  source,
  fileRel = "<memory>",
  importedConstants = new Map(),
  importedPathFns = new Map(),
) {
  if (!/(?:writeFile|writeText|copyFile|createAtomicJsonStore)/.test(source)) return []
  const stripped = stripComments(source)
  const runtimeCode = stripTsInterfaceAndTypeBlocks(stripped)
  const maskedRuntime = maskTsLiteralsPreservingOffsets(runtimeCode)
  const meta = importedPathFns?.[PATH_FNS_META_SYM]
  const fileImports = new Map()
  const modulePathFns = new Map()

  const { imports } = collectModuleImportsAndReexports(runtimeCode, maskedRuntime)
  for (const { specs, fromSpec } of imports) {
    const targetFile = meta?.entryByFile
      ? resolveTsModulePath(fileRel, fromSpec, meta.entryByFile)
      : null
    const targetExports = targetFile ? meta.byFileExports.get(targetFile) : null

    for (const { orig, alias } of specs) {
      if (targetExports) {
        if (targetExports.constants.has(orig)) fileImports.set(alias, targetExports.constants.get(orig))
        if (targetExports.fns.has(orig)) modulePathFns.set(alias, targetExports.fns.get(orig))
        continue
      }
      if (importedConstants.has(orig)) fileImports.set(alias, importedConstants.get(orig))
      if (importedPathFns.has(orig)) modulePathFns.set(alias, importedPathFns.get(orig))
    }
  }

  const localFns = parseTsFunctionBodies(runtimeCode)
  const bindings = buildTsScopedBindings(runtimeCode, localFns, fileImports)
  const ctx = { fns: new Map(localFns), bindings, file: fileRel }

  // 仅引入本文件显式 import 的跨文件导出路径函数（按导出模块的词法上下文求值，杜绝同名污染）
  for (const [alias, fnDef] of modulePathFns.entries()) {
    if (!ctx.fns.has(alias)) ctx.fns.set(alias, fnDef)
  }
  const fns = ctx.fns

  // 识别把路径参数透传给 `writeFile*` / `copyFile`（含成员方法与多跳转发）的薄封装函数
  const wrapperForwarders = new Map()
  for (let pass = 0; pass < 4; pass += 1) {
    let added = false
    const curWrappers = [...wrapperForwarders.keys()]
    const innerCallRe = new RegExp(
      `\\b(${[...TS_DIRECT_WRITE_METHODS, ...curWrappers].join("|")})\\s*\\(`,
      "g",
    )
    for (const fn of localFns.values()) {
      const fnMasked = maskTsLiteralsPreservingOffsets(fn.body)
      for (const wm of fnMasked.matchAll(innerCallRe)) {
        const fnCalled = wm[1]
        const openIdx = fn.body.indexOf("(", wm.index)
        const call = extractTsCallArgList(fn.body, openIdx)
        if (!call) continue
        const prefix = fnMasked.slice(Math.max(0, wm.index - 24), wm.index)
        if (isClipboardWriteTextCall(prefix, fnCalled, call)) continue

        const innerFwd = wrapperForwarders.get(fnCalled)
        let targetExpr = null
        if (fnCalled === "writeFilesAtomic") {
          const innerArg0 = call.args[0]?.trim() ?? ""
          const pairMatch = innerArg0.match(/^\[\s*\[\s*([^,\]]+)/)
          targetExpr = pairMatch?.[1]?.trim() ?? null
        } else {
          const argIdx = innerFwd ? innerFwd.paramIdx : fnCalled === "copyFile" ? 1 : 0
          targetExpr = call.args[argIdx]?.trim() ?? null
        }
        if (!targetExpr) continue
        const pIdx = fn.params.indexOf(targetExpr)
        if (pIdx !== -1 && !innerFwd?.deriveReplace) {
          if (!wrapperForwarders.has(fn.name)) {
            wrapperForwarders.set(fn.name, { paramIdx: pIdx, deriveReplace: null })
            added = true
          }
        } else {
          const repParam = targetExpr.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\.replace\(/)
          if (repParam && fn.params.indexOf(repParam[1]) !== -1) {
            if (!wrapperForwarders.has(fn.name)) {
              wrapperForwarders.set(fn.name, {
                paramIdx: fn.params.indexOf(repParam[1]),
                deriveReplace: targetExpr,
              })
              added = true
            }
          } else {
            const fnScoped = buildTsScopedBindings(fn.body, new Map(), fileImports)
            const cand = fnScoped.get(targetExpr)?.[0]?.expr
            const repIdent = cand?.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\.replace\(/)
            if (repIdent && fn.params.indexOf(repIdent[1]) !== -1 && !wrapperForwarders.has(fn.name)) {
              wrapperForwarders.set(fn.name, {
                paramIdx: fn.params.indexOf(repIdent[1]),
                deriveReplace: cand,
              })
              added = true
            }
          }
        }
      }
    }
    if (!added) break
  }

  const writes = []
  const seen = new Set()
  const addTarget = (rawTarget, line, primitive) => {
    const normalized = normalizeNovelJsonTarget(rawTarget)
    if (!normalized) return
    const key = `${normalized}@@${primitive}@@${line}`
    if (seen.has(key)) return
    seen.add(key)
    writes.push({ target: normalized, line, primitive })
  }

  // 1) 扫描 `createAtomicJsonStore`（支持任意嵌套泛型 `<...>`，无法解析字面 `.json` 时兜底归入 `.novel/*.json`）
  for (const { index, call } of scanCreateAtomicJsonStoreCalls(runtimeCode, maskedRuntime)) {
    const line = lineNumberAt(runtimeCode, index)
    const arg0 = call.args[0]
    if (!arg0) {
      addTarget(".novel/*.json", line, "createAtomicJsonStore")
      continue
    }
    const resolvedStores = evalTsPathExpr(arg0, index, ctx)
    let sawUnresolvedBranch = resolvedStores.length === 0
    for (const relStore of resolvedStores) {
      const cleanedRel = relStore.replace(/^\.\/?\.novel\//, "").replace(/^\/+/, "")
      const candidate = `.novel/${cleanedRel}`
      if (normalizeNovelJsonTarget(candidate)) {
        addTarget(candidate, line, "createAtomicJsonStore")
      } else {
        sawUnresolvedBranch = true
      }
    }
    if (sawUnresolvedBranch) {
      addTarget(".novel/*.json", line, "createAtomicJsonStore")
    }
  }

  // 2) 扫描全部写原语与转发包装（支持任意 `<expr>.method` / `<expr>?.method` 接收者）
  const wrapperNames = [...wrapperForwarders.keys()]
  const writeCallRe = new RegExp(
    `(?:^|[^\\w$])(?:\\??\\.)?(${[...TS_DIRECT_WRITE_METHODS, ...wrapperNames].join("|")})\\s*\\(`,
    "g",
  )

  for (const m of maskedRuntime.matchAll(writeCallRe)) {
    const fnName = m[1]
    const nameOffset = m[0].lastIndexOf(fnName)
    const callIdentIdx = m.index + Math.max(0, nameOffset)
    const openParenIdx = runtimeCode.indexOf("(", callIdentIdx + fnName.length)
    if (openParenIdx === -1) continue
    const prefix = maskedRuntime.slice(Math.max(0, callIdentIdx - 32), callIdentIdx)
    if (/\b(?:function|async\s+function|async|import|class)\s*$/.test(prefix)) continue
    if (/\b[A-Za-z_$][A-Za-z0-9_$]*\s*:\s*$/.test(prefix)) continue

    const call = extractTsCallArgList(runtimeCode, openParenIdx)
    if (!call) continue
    const afterParen = skipWsAndComments(runtimeCode, call.closeIdx + 1)
    if (runtimeCode[afterParen] === "{") continue
    if (isClipboardWriteTextCall(prefix, fnName, call)) continue

    const line = lineNumberAt(runtimeCode, callIdentIdx)

    if (fnName === "writeFilesAtomic") {
      const arg0 = call.args[0]?.trim()
      if (!arg0) continue
      if (arg0.startsWith("[")) {
        const inner = arg0.slice(1, arg0.lastIndexOf("]"))
        for (const pair of splitTopLevelCommas(inner)) {
          const p = pair.trim()
          if (p.startsWith("[") && p.endsWith("]")) {
            const pairItems = splitTopLevelCommas(p.slice(1, -1))
            if (pairItems[0]) {
              for (const val of evalTsPathExpr(pairItems[0], callIdentIdx, ctx)) {
                addTarget(val, line, "writeFilesAtomic")
              }
            }
          }
        }
      } else if (/^allFiles\.map\b/.test(arg0)) {
        const nearSlice = runtimeCode.slice(Math.max(0, callIdentIdx - 1500), callIdentIdx)
        for (const pm of nearSlice.matchAll(/\bpath\s*:\s*([^,\n}]+)/g)) {
          for (const val of evalTsPathExpr(pm[1], callIdentIdx, ctx)) {
            addTarget(val, line, "writeFilesAtomic")
          }
        }
      }
      continue
    }

    const fwd = wrapperForwarders.get(fnName)
    const argIdx = fwd ? fwd.paramIdx : fnName === "copyFile" ? 1 : 0
    const targetArg = call.args[argIdx]
    if (!targetArg) continue
    const trimmedArg = targetArg.trim()

    if (trimmedArg.includes("relativePath") && trimmedArg.includes("root")) {
      for (const [alias, importedVal] of fileImports.entries()) {
        if (runtimeCode.includes(alias) && typeof importedVal === "string") {
          const normImport = normalizeNovelJsonTarget(importedVal)
          if (normImport) addTarget(normImport, line, fnName)
        }
      }
    }

    const resolvedVals = evalTsPathExpr(trimmedArg, callIdentIdx, ctx)
    if (fwd?.deriveReplace) {
      const wrapFn = fns.get(fnName)
      const pName = wrapFn?.params[fwd.paramIdx]
      if (pName) {
        const deriveEnv = new Map([[pName, resolvedVals]])
        for (const derived of evalTsPathExpr(fwd.deriveReplace, wrapFn.end, ctx, deriveEnv)) {
          addTarget(derived, line, fnName)
        }
      }
    } else {
      for (const val of resolvedVals) {
        addTarget(val, line, fnName)
      }
    }
  }

  return writes
}

function collectTsExportedNovelConstants(tsEntries) {
  const constants = new Map()
  for (const { code } of tsEntries) {
    const stripped = stripComments(code)
    for (const m of stripped.matchAll(
      /\bexport\s+const\s+([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=\s*(["'`])(\.novel\/[^"'`]+)\2/g,
    )) {
      constants.set(m[1], m[3])
    }
  }
  return constants
}

function collectTsExportedPathFns(tsEntries, importedConstants = new Map()) {
  const rawEntryByFile = new Map()
  for (const { file, code } of tsEntries) {
    if (isTestOrHelper(file) || /(?:^|\/)__mocks__\//.test(file)) continue
    rawEntryByFile.set(file.replace(/\\/g, "/"), code)
  }

  let targetFiles = [...rawEntryByFile.keys()]
  if (targetFiles.length > 50) {
    const seedRe = /\.novel\b|\.snapshot\b|\bsnapshot|writeFile|writeText|copyFile|createAtomicJsonStore/
    const closure = new Set()
    const queue = []
    for (const [normFile, code] of rawEntryByFile.entries()) {
      if (seedRe.test(code)) {
        closure.add(normFile)
        queue.push(normFile)
      }
    }
    while (queue.length > 0) {
      const curFile = queue.shift()
      const code = rawEntryByFile.get(curFile)
      if (!code) continue
      for (const m of code.matchAll(/\b(?:import|export)\s+(?:\{[^}]*\}|\*)\s*from\s*["']([^"']+)["']/g)) {
        const target = resolveTsModulePath(curFile, m[1], rawEntryByFile)
        if (target && !closure.has(target)) {
          closure.add(target)
          queue.push(target)
        }
      }
    }
    targetFiles = [...closure]
  }

  const entryByFile = new Map()
  const modules = new Map()

  for (const normFile of targetFiles) {
    const code = rawEntryByFile.get(normFile)
    if (!code || !/\bexport\b/.test(code)) continue
    const stripped = stripComments(code)
    const runtimeCode = stripTsInterfaceAndTypeBlocks(stripped)
    const masked = maskTsLiteralsPreservingOffsets(runtimeCode)
    const parsedFns = parseTsFunctionBodies(runtimeCode)
    const modBindings = buildTsScopedBindings(runtimeCode, parsedFns, importedConstants)
    const moduleCtx = { fns: new Map(parsedFns), bindings: modBindings, file: normFile }

    const directFns = new Map()
    const directConstExprs = new Map()
    const { imports, namedReexports, starReexports, localReexports } = collectModuleImportsAndReexports(
      runtimeCode,
      masked,
    )

    for (const [name, def] of parsedFns.entries()) {
      def.moduleCtx = moduleCtx
      if (def.isExported) directFns.set(name, def)
    }

    for (const m of masked.matchAll(/\b(export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
      const name = m[2]
      if (parsedFns.has(name) || !m[1]) continue
      const candidate = modBindings.get(name)?.find((b) => b.fnStart === -1)
      if (candidate) directConstExprs.set(name, { expr: candidate.expr, pos: candidate.pos })
    }

    for (const { orig, alias } of localReexports) {
      if (parsedFns.has(orig)) directFns.set(alias, parsedFns.get(orig))
      const topBind = modBindings.get(orig)?.find((b) => b.fnStart === -1)
      if (topBind) directConstExprs.set(alias, { expr: topBind.expr, pos: topBind.pos })
    }

    entryByFile.set(normFile, code)
    modules.set(normFile, {
      file: normFile,
      moduleCtx,
      directFns,
      directConstExprs,
      namedReexports,
      starReexports,
      imports,
    })
  }

  const resolvedAllExportsMemo = new Map()
  const resolveAllModuleExports = (file, visited = new Set()) => {
    if (resolvedAllExportsMemo.has(file)) return resolvedAllExportsMemo.get(file)
    const mod = modules.get(file)
    if (!mod || visited.has(file)) return { fns: new Map(), constExprs: new Map() }
    const nextVisited = new Set(visited)
    nextVisited.add(file)

    const fns = new Map(mod.directFns)
    const constExprs = new Map()
    for (const [k, info] of mod.directConstExprs.entries()) {
      constExprs.set(k, { ...info, moduleCtx: mod.moduleCtx })
    }

    for (const spec of mod.starReexports) {
      const target = resolveTsModulePath(file, spec, entryByFile)
      if (!target) continue
      const sub = resolveAllModuleExports(target, nextVisited)
      for (const [k, v] of sub.fns.entries()) if (!fns.has(k)) fns.set(k, v)
      for (const [k, v] of sub.constExprs.entries()) if (!constExprs.has(k)) constExprs.set(k, v)
    }

    for (const { specs, fromSpec } of mod.namedReexports) {
      const target = resolveTsModulePath(file, fromSpec, entryByFile)
      if (!target) continue
      const sub = resolveAllModuleExports(target, nextVisited)
      for (const { orig, alias } of specs) {
        if (sub.fns.has(orig)) fns.set(alias, sub.fns.get(orig))
        if (sub.constExprs.has(orig)) constExprs.set(alias, sub.constExprs.get(orig))
      }
    }

    const res = { fns, constExprs }
    resolvedAllExportsMemo.set(file, res)
    return res
  }

  // 把模块间导入的常量与辅助函数接线到每个模块的 `moduleCtx`（先接线辅助函数再求值路径）
  for (let pass = 0; pass < 2; pass += 1) {
    for (const mod of modules.values()) {
      for (const { specs, fromSpec } of mod.imports) {
        const target = resolveTsModulePath(mod.file, fromSpec, entryByFile)
        if (!target) continue
        const targetExports = resolveAllModuleExports(target)
        for (const { orig, alias } of specs) {
          if (targetExports.fns.has(orig) && !mod.moduleCtx.fns.has(alias)) {
            mod.moduleCtx.fns.set(alias, targetExports.fns.get(orig))
          }
          if (targetExports.constExprs.has(orig)) {
            const cInfo = targetExports.constExprs.get(orig)
            const vals = evalTsPathExpr(cInfo.expr, cInfo.pos, cInfo.moduleCtx, new Map(), 0)
            if (vals.length === 1 && vals[0] !== "*") {
              mod.moduleCtx.bindings.set(alias, [
                { pos: -1, expr: JSON.stringify(vals[0]), fnStart: -1, fnEnd: Infinity },
              ])
            }
          }
        }
      }
    }
  }

  // 评估并筛选导出路径函数与常量（不依赖函数体字面包含 `.novel/`，支持 `NOVEL_DIR + STATUS_FILE` 组合与 barrel 再导出）
  const pathFns = new Map()
  const byFileExports = new Map()
  const hitsNovelPath = (fnName, def, fnCtx) => {
    if (fnName.startsWith("snapshot")) return true
    if (def.body.includes(".novel/") || def.body.includes(".snapshot.json")) return true
    const paramEnv = new Map(def.params.map((p) => [p, ["*"]]))
    const vals = def.rets.flatMap((ret) => evalTsPathExpr(ret, def.end, fnCtx, paramEnv, 0))
    return vals.some((v) => {
      if (normalizeNovelJsonTarget(v) !== null) return true
      const slash = String(v).replace(/\\/g, "/")
      return /(?:^|\/)\.novel(?:\/|$)/.test(slash) || slash.includes(".snapshot.json")
    })
  }

  for (const mod of modules.values()) {
    const allExports = resolveAllModuleExports(mod.file)
    const exportedPathFns = new Map()
    const exportedConstants = new Map()

    for (const [exportName, def] of allExports.fns.entries()) {
      const fnCtx = def.moduleCtx ?? mod.moduleCtx
      if (hitsNovelPath(exportName, def, fnCtx) || hitsNovelPath(def.name, def, fnCtx)) {
        exportedPathFns.set(exportName, def)
        if (!pathFns.has(exportName)) pathFns.set(exportName, def)
      }
    }

    for (const [exportName, cInfo] of allExports.constExprs.entries()) {
      const vals = evalTsPathExpr(cInfo.expr, cInfo.pos, cInfo.moduleCtx, new Map(), 0)
      if (vals.length === 1 && vals[0] !== "*") {
        exportedConstants.set(exportName, vals[0])
      }
    }

    byFileExports.set(mod.file, { fns: exportedPathFns, constants: exportedConstants })
  }

  pathFns[PATH_FNS_META_SYM] = { entryByFile, byFileExports }
  return pathFns
}

function collectRustConstants(rustEntries) {
  const constants = new Map()
  for (const { code } of rustEntries) {
    const stripped = stripRustCfgTestBlocks(stripRustComments(code))
    for (const m of stripped.matchAll(
      /\b(?:pub(?:\s*\([^)]+\))?\s+)?const\s+([A-Z][A-Z0-9_]*)\s*:\s*&str\s*=\s*"([^"]+)"\s*;/g,
    )) {
      constants.set(m[1], m[2])
    }
  }
  return constants
}

function parseRustFnScopesAndBindings(prod) {
  const fnDefs = new Map()
  const fnRanges = []
  for (const m of prod.matchAll(/\bfn\s+([a-z_][a-z0-9_]*)\s*(?:<[^>]*>)?\s*\(/g)) {
    const fnName = m[1]
    const openParen = prod.indexOf("(", m.index)
    const closeParen = findMatchingRustClose(prod, openParen, "(", ")")
    if (closeParen === -1) continue
    let braceIdx = prod.indexOf("{", closeParen)
    const semiIdx = prod.indexOf(";", closeParen)
    if (braceIdx === -1 || (semiIdx !== -1 && semiIdx < braceIdx)) continue
    const closeBrace = findMatchingRustClose(prod, braceIdx, "{", "}")
    if (closeBrace === -1) continue
    fnRanges.push([braceIdx, closeBrace])
    const retTypeSlice = prod.slice(closeParen + 1, braceIdx)
    if (/\b(?:PathBuf|String)\b/.test(retTypeSlice)) {
      const params = splitTopLevelCommas(prod.slice(openParen + 1, closeParen))
        .map((p) => p.split(":")[0]?.replace(/^mut\s+/, "").trim())
        .filter((p) => p && /^[a-z_][a-z0-9_]*$/.test(p))
      fnDefs.set(fnName, {
        params,
        body: prod.slice(braceIdx + 1, closeBrace).trim(),
        end: closeBrace,
      })
    }
  }

  const enclosingRange = (pos) => {
    let best = [-1, Infinity]
    for (const [s, e] of fnRanges) {
      if (pos >= s && pos <= e && e - s < best[1] - best[0]) best = [s, e]
    }
    return best
  }

  const localBindings = new Map()
  for (const m of prod.matchAll(/\blet\s+(?:mut\s+)?([a-z_][a-z0-9_]*)(?:\s*:[^=;\n]+)?\s*=\s*/g)) {
    const rhsStart = m.index + m[0].length
    let i = rhsStart
    let depth = 0
    while (i < prod.length) {
      const skipped = skipRustStringOrComment(prod, i)
      if (skipped !== -1) {
        i = skipped
        continue
      }
      const ch = prod[i]
      if (ch === "(" || ch === "[" || ch === "{") depth++
      else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1)
      else if (ch === ";" && depth === 0) break
      i++
    }
    const rhs = prod.slice(rhsStart, i).trim()
    const [fnStart, fnEnd] = enclosingRange(m.index)
    const list = localBindings.get(m[1]) ?? []
    list.push({ pos: m.index, expr: rhs, fnStart, fnEnd })
    localBindings.set(m[1], list)
  }

  return { fnDefs, localBindings }
}

function extractRustTailExpr(body) {
  const stmts = []
  let start = 0
  let i = 0
  let depth = 0
  while (i < body.length) {
    const skipped = skipRustStringOrComment(body, i)
    if (skipped !== -1) {
      i = skipped
      continue
    }
    const ch = body[i]
    if (ch === "(" || ch === "[" || ch === "{") depth++
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1)
      if (depth === 0 && ch === "}") {
        const chunk = body.slice(start, i + 1).trim()
        if (chunk) stmts.push(chunk)
        start = i + 1
      }
    } else if (ch === ";" && depth === 0) {
      const chunk = body.slice(start, i).trim()
      if (chunk) stmts.push(chunk)
      start = i + 1
    }
    i++
  }
  const tail = body.slice(start).trim()
  if (tail) stmts.push(tail)

  for (let idx = stmts.length - 1; idx >= 0; idx--) {
    const s = stmts[idx]
    if (!s || /^let\b/.test(s) || /^(?:if|while|for|loop)\b/.test(s)) continue
    return s
  }
  return body
}

function collectRustSharedPathFns(rustEntries, rustConstants = new Map()) {
  const sharedFns = new Map()
  const constKeys = [...rustConstants.keys()]
  for (const { code } of rustEntries) {
    const prod = stripRustCfgTestBlocks(stripRustComments(code))
    const { fnDefs } = parseRustFnScopesAndBindings(prod)
    for (const [name, def] of fnDefs.entries()) {
      const hasNovelConst = constKeys.some((k) => new RegExp(`\\b${k}\\b`).test(def.body))
      if (
        def.body.includes(".novel") ||
        def.body.includes("join_rel") ||
        def.body.includes("GATE_HALT_FILE") ||
        hasNovelConst
      ) {
        sharedFns.set(name, def)
      }
    }
  }
  return sharedFns
}

function collectRustVariantFieldExprs(rustEntries) {
  const fieldExprs = new Map() // "Variant.field" -> expr
  for (const { code } of rustEntries) {
    const prod = stripRustCfgTestBlocks(stripRustComments(code))
    for (const m of prod.matchAll(/\b([A-Z][A-Za-z0-9_]*)\s*\{/g)) {
      const variantName = m[1]
      const openIdx = prod.indexOf("{", m.index)
      const closeIdx = findMatchingRustClose(prod, openIdx, "{", "}")
      if (closeIdx === -1) continue
      const body = prod.slice(openIdx + 1, closeIdx)
      for (const fieldPart of splitTopLevelCommas(body)) {
        const kv = fieldPart.match(/^\s*([a-z_][a-z0-9_]*)\s*:\s*([\s\S]+)$/)
        if (!kv) continue
        const [, fieldName, valExpr] = kv
        const trimmedVal = valExpr.trim()
        if (!trimmedVal || trimmedVal === fieldName || /:\s*String\b/.test(fieldPart)) continue
        fieldExprs.set(`${variantName}.${fieldName}`, trimmedVal)
      }
    }
  }
  return fieldExprs
}

function splitRustJoinChain(expr) {
  const joinMatches = []
  let i = 0
  let depth = 0
  while (i < expr.length) {
    const skipped = skipRustStringOrComment(expr, i)
    if (skipped !== -1) {
      i = skipped
      continue
    }
    const ch = expr[i]
    if (ch === "(" || ch === "[" || ch === "{") depth++
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1)
    else if (depth === 0 && expr.slice(i).startsWith(".join")) {
      const after = expr.slice(i + 5)
      const parenOffset = after.search(/\S/)
      if (parenOffset !== -1 && after[parenOffset] === "(") {
        const openIdx = i + 5 + parenOffset
        const closeIdx = findMatchingRustClose(expr, openIdx, "(", ")")
        if (closeIdx !== -1) {
          joinMatches.push({ dotPos: i, arg: expr.slice(openIdx + 1, closeIdx), endPos: closeIdx })
          i = closeIdx + 1
          continue
        }
      }
    }
    i++
  }
  if (joinMatches.length === 0) return null
  return {
    receiver: expr.slice(0, joinMatches[0].dotPos).trim(),
    joins: joinMatches.map((j) => j.arg),
  }
}

function unwrapRustWrapperExpr(expr) {
  let cur = expr.trim()
  for (let step = 0; step < 8; step++) {
    const prev = cur
    cur = cur
      .replace(/^&(?:mut\s+)?/, "")
      .replace(/\?+$/, "")
      .replace(/\.(?:clone|as_path|to_path_buf|as_deref|into|unwrap|unwrap_or_default|ok)\s*\(\s*\)$/, "")
      .replace(/\.replace\s*\(\s*'\/'\s*,\s*std::path::MAIN_SEPARATOR_STR\s*\)/g, "")
      .trim()
    const wrapMatch = cur.match(/^(?:Ok|Some|(?:std::path::)?Path::new|(?:std::path::)?PathBuf::from)\s*\(/)
    if (wrapMatch) {
      const openIdx = cur.indexOf("(")
      const closeIdx = findMatchingRustClose(cur, openIdx, "(", ")")
      if (closeIdx === cur.length - 1) {
        cur = cur.slice(openIdx + 1, closeIdx).trim()
      }
    }
    if (cur === prev) break
  }
  return cur
}

function evalRustExprToNovelPaths(
  expr,
  pos,
  rustConstMap,
  scopeCtx,
  sharedFnMap = new Map(),
  paramEnv = new Map(),
  depth = 0,
  variantFieldMap = new Map(),
) {
  if (!expr || depth > 12) return []
  const cleaned = unwrapRustWrapperExpr(expr)
  if (!cleaned) return []

  const lit = unquoteSimpleLiteral(cleaned)
  if (lit !== null && cleaned.startsWith('"')) return [lit]

  if (paramEnv.has(cleaned)) return paramEnv.get(cleaned)

  if (/^[A-Z][A-Z0-9_]*$/.test(cleaned) && rustConstMap.has(cleaned)) {
    return [rustConstMap.get(cleaned)]
  }
  if (/^[a-z_][a-z0-9_]*$/.test(cleaned)) {
    const candidates = scopeCtx.localBindings.get(cleaned) ?? []
    let best = null
    for (const b of candidates) {
      if (b.fnStart === -1 || (pos >= b.fnStart && pos <= b.fnEnd && b.pos <= pos)) {
        if (!best || b.pos > best.pos) best = b
      }
    }
    if (best) {
      return evalRustExprToNovelPaths(
        best.expr,
        best.pos,
        rustConstMap,
        scopeCtx,
        sharedFnMap,
        new Map(),
        depth + 1,
        variantFieldMap,
      )
    }
    if (variantFieldMap.size > 0 && scopeCtx.matchBindings) {
      for (const mb of scopeCtx.matchBindings) {
        if (mb.field === cleaned && pos >= mb.armStart && pos <= mb.armEnd) {
          const constructorExpr = variantFieldMap.get(`${mb.variant}.${mb.field}`)
          if (constructorExpr) {
            return evalRustExprToNovelPaths(
              constructorExpr,
              mb.armStart,
              rustConstMap,
              scopeCtx,
              sharedFnMap,
              new Map(),
              depth + 1,
              variantFieldMap,
            )
          }
        }
      }
    }
    return []
  }

  if (cleaned.startsWith("format!")) {
    const openIdx = cleaned.indexOf("(")
    const closeIdx = openIdx !== -1 ? findMatchingRustClose(cleaned, openIdx, "(", ")") : -1
    if (closeIdx !== -1) {
      const parts = splitTopLevelCommas(cleaned.slice(openIdx + 1, closeIdx))
      const fmtStr = unquoteSimpleLiteral(parts[0] ?? "")
      if (fmtStr !== null) {
        let argCursor = 1
        const formatted = fmtStr.replace(/\{([^}]*)\}/g, (_all, spec) => {
          const key = spec.split(":")[0].trim()
          if (!key || /^\d+$/.test(key)) {
            const idx = key ? Number(key) + 1 : argCursor++
            const argExpr = parts[idx]
            if (!argExpr) return "*"
            const vals = evalRustExprToNovelPaths(
              argExpr,
              pos,
              rustConstMap,
              scopeCtx,
              sharedFnMap,
              paramEnv,
              depth + 1,
              variantFieldMap,
            )
            return vals.length > 0 ? vals[0] : "*"
          }
          if (/^[A-Z][A-Z0-9_]*$/.test(key) && rustConstMap.has(key)) {
            return rustConstMap.get(key)
          }
          const vals = evalRustExprToNovelPaths(
            key,
            pos,
            rustConstMap,
            scopeCtx,
            sharedFnMap,
            paramEnv,
            depth + 1,
            variantFieldMap,
          )
          return vals.length > 0 ? vals[0] : "*"
        })
        return [formatted]
      }
    }
  }

  const chain = splitRustJoinChain(cleaned)
  if (chain) {
    const segs = []
    if (chain.receiver) {
      const recVals = evalRustExprToNovelPaths(
        chain.receiver,
        pos,
        rustConstMap,
        scopeCtx,
        sharedFnMap,
        paramEnv,
        depth + 1,
        variantFieldMap,
      )
      if (recVals.length > 0 && recVals[0]) segs.push(recVals[0])
    }
    for (const jArg of chain.joins) {
      const vals = evalRustExprToNovelPaths(
        jArg,
        pos,
        rustConstMap,
        scopeCtx,
        sharedFnMap,
        paramEnv,
        depth + 1,
        variantFieldMap,
      )
      segs.push(vals.length > 0 ? vals[0] : "*")
    }
    if (segs.length > 0) return [segs.join("/").replace(/\/+/g, "/")]
  }

  const fnCallMatch = cleaned.match(/^([a-z_][a-z0-9_]*)\s*\(/)
  if (fnCallMatch) {
    const openIdx = cleaned.indexOf("(")
    const closeIdx = findMatchingRustClose(cleaned, openIdx, "(", ")")
    if (closeIdx === cleaned.length - 1) {
      const fnName = fnCallMatch[1]
      const args = splitTopLevelCommas(cleaned.slice(openIdx + 1, closeIdx))
      if (
        (fnName === "abs" ||
          fnName === "anchored_state_path" ||
          fnName === "state_file" ||
          fnName === "join_rel") &&
        args[1]
      ) {
        return evalRustExprToNovelPaths(
          args[1],
          pos,
          rustConstMap,
          scopeCtx,
          sharedFnMap,
          paramEnv,
          depth + 1,
          variantFieldMap,
        )
      }
      const fnDef = scopeCtx.fnDefs.get(fnName) ?? sharedFnMap.get(fnName)
      if (fnDef) {
        const nextEnv = new Map()
        fnDef.params.forEach((p, idx) => {
          const vals = args[idx]
            ? evalRustExprToNovelPaths(
                args[idx],
                pos,
                rustConstMap,
                scopeCtx,
                sharedFnMap,
                paramEnv,
                depth + 1,
                variantFieldMap,
              )
            : []
          if (vals.length > 0) nextEnv.set(p, vals)
        })
        const tailExpr = extractRustTailExpr(fnDef.body)
        return evalRustExprToNovelPaths(
          tailExpr,
          fnDef.end,
          rustConstMap,
          scopeCtx,
          sharedFnMap,
          nextEnv,
          depth + 1,
          variantFieldMap,
        )
      }
    }
  }

  return []
}

function extractRustCallArgList(code, openParenIdx) {
  const closeIdx = findMatchingRustClose(code, openParenIdx, "(", ")")
  if (closeIdx === -1) return null
  return { args: splitTopLevelCommas(code.slice(openParenIdx + 1, closeIdx)), closeIdx }
}

/**
 * 从单个 Rust 文件源码（排除注释与 `#[cfg(test)]`）提取写入 `.novel/<subpath>.json` 的真实落盘点。
 */
export function parseNovelJsonWriteTargetsFromRustSource(
  source,
  _fileRel = "<memory>",
  rustConstMap = collectRustConstants([{ code: source }]),
  sharedFnMap = new Map(),
  variantFieldMap = new Map(),
) {
  const prod = stripRustCfgTestBlocks(stripRustComments(source))
  const scopeCtx = parseRustFnScopesAndBindings(prod)
  scopeCtx.matchBindings = []
  for (const m of prod.matchAll(/\b([A-Z][A-Za-z0-9_]*)\s*\{\s*([a-z_][a-z0-9_]*)\s*\}\s*=>\s*\{/g)) {
    const braceIdx = prod.indexOf("{", m.index + m[0].length - 1)
    const closeBrace = braceIdx !== -1 ? findMatchingRustClose(prod, braceIdx, "{", "}") : -1
    if (closeBrace !== -1) {
      scopeCtx.matchBindings.push({
        variant: m[1],
        field: m[2],
        armStart: braceIdx,
        armEnd: closeBrace,
      })
    }
  }

  const writes = []
  const seen = new Set()
  const addTarget = (rawTarget, line, primitive) => {
    const normalized = normalizeNovelJsonTarget(rawTarget)
    if (!normalized) return
    const key = `${normalized}@@${primitive}@@${line}`
    if (seen.has(key)) return
    seen.add(key)
    writes.push({ target: normalized, line, primitive })
  }

  const arg0WriteRe =
    /\b((?:std::)?fs::write|(?:std::)?fs::File::create|write_atomic_physical_bytes|write_project_file|write_new_snapshot_file|write_unique_file_synced)\s*\(/g
  for (const m of prod.matchAll(arg0WriteRe)) {
    const openIdx = prod.indexOf("(", m.index)
    const call = extractRustCallArgList(prod, openIdx)
    if (!call || !call.args[0]) continue
    const line = lineNumberAt(prod, m.index)
    for (const resolved of evalRustExprToNovelPaths(
      call.args[0],
      m.index,
      rustConstMap,
      scopeCtx,
      sharedFnMap,
      new Map(),
      0,
      variantFieldMap,
    )) {
      addTarget(resolved, line, m[1])
    }
  }

  for (const m of prod.matchAll(/OpenOptions::new\s*\(\s*\)([\s\S]{0,400}?)\.open\s*\(/g)) {
    const chain = m[1]
    if (!/\.(?:write|append|create|create_new|truncate)\s*\(\s*true\s*\)/.test(chain)) continue
    const openIdx = m.index + m[0].length - 1
    const call = extractRustCallArgList(prod, openIdx)
    if (!call || !call.args[0]) continue
    const line = lineNumberAt(prod, m.index)
    for (const resolved of evalRustExprToNovelPaths(
      call.args[0],
      m.index,
      rustConstMap,
      scopeCtx,
      sharedFnMap,
      new Map(),
      0,
      variantFieldMap,
    )) {
      addTarget(resolved, line, "OpenOptions::open(write)")
    }
  }

  // #202.5: prepare_pull_commit_dir 委派 sync_target_retry::commit_staged_pull_dir 将 target_dir/manifest.json 原子落盘
  for (const m of prod.matchAll(/\bprepare_pull_commit_dir\s*\(/g)) {
    const openIdx = prod.indexOf("(", m.index)
    const call = extractRustCallArgList(prod, openIdx)
    if (!call || !call.args[1]) continue
    const line = lineNumberAt(prod, m.index)
    const manifestName = rustConstMap.get("REMOTE_MANIFEST_FILE") ?? "manifest.json"
    for (const resolvedDir of evalRustExprToNovelPaths(
      call.args[1],
      m.index,
      rustConstMap,
      scopeCtx,
      sharedFnMap,
      new Map(),
      0,
      variantFieldMap,
    )) {
      addTarget(`${resolvedDir.replace(/\/+$/, "")}/${manifestName}`, line, "prepare_pull_commit_dir")
    }
  }

  for (const m of prod.matchAll(/\b((?:std::)?fs::rename|rename_with_windows_retry)\s*\(/g)) {
    const openIdx = prod.indexOf("(", m.index)
    const call = extractRustCallArgList(prod, openIdx)
    if (!call || !call.args[1]) continue
    const line = lineNumberAt(prod, m.index)
    const destExpr = call.args[1].trim()
    for (const resolved of evalRustExprToNovelPaths(
      destExpr,
      m.index,
      rustConstMap,
      scopeCtx,
      sharedFnMap,
      new Map(),
      0,
      variantFieldMap,
    )) {
      addTarget(resolved, line, m[1])
    }

    if (destExpr === "target" && /\brestore_targets\b/.test(prod)) {
      for (const constName of ["STATUS_FILE", "PROJECTION_STATUS_FILE"]) {
        if (rustConstMap.has(constName)) addTarget(rustConstMap.get(constName), line, "fs::rename(restore_targets)")
      }
      const worldMatch = prod.match(/\bWORLD_STATE_FILES\b[\s\S]*?=\s*\[([\s\S]*?)\];/)
      if (worldMatch) {
        for (const fLit of worldMatch[1].matchAll(/"([a-z0-9-]+\.json)"/g)) {
          addTarget(`.novel/${fLit[1]}`, line, "fs::rename(WORLD_STATE_FILES)")
        }
      }
    }

    if (destExpr === "to" && rustConstMap.has("STATUS_REL") && prod.includes("project.join(STATUS_REL)")) {
      addTarget(rustConstMap.get("STATUS_REL"), line, "fs::rename(STATUS_REL)")
    }
  }

  return writes
}

/** 校验全部 `.novel/<subpath>.json` 真实落盘点均在 `allowlist` 授权的单一/受控写入者集合内。 */
export function validateNovelJsonWriters({
  tsEntries,
  rustEntries = [],
  allowlist = NOVEL_JSON_WRITER_ALLOWLIST,
}) {
  const tsConstants = collectTsExportedNovelConstants(tsEntries)
  const tsPathFns = collectTsExportedPathFns(tsEntries, tsConstants)
  const rustConstants = collectRustConstants(rustEntries)
  const rustSharedFns = collectRustSharedPathFns(rustEntries, rustConstants)
  const rustVariantFields = collectRustVariantFieldExprs(rustEntries)
  const observed = new Map() // target -> Map<file, Set<string>>

  const recordSite = (target, file, line, primitive) => {
    let byFile = observed.get(target)
    if (!byFile) {
      byFile = new Map()
      observed.set(target, byFile)
    }
    let labels = byFile.get(file)
    if (!labels) {
      labels = new Set()
      byFile.set(file, labels)
    }
    labels.add(`${primitive}@L${line}`)
  }

  for (const { file, code } of tsEntries) {
    if (isTestOrHelper(file) || /(?:^|\/)__mocks__\//.test(file)) continue
    for (const site of parseNovelJsonWriteTargetsFromTsSource(code, file, tsConstants, tsPathFns)) {
      recordSite(site.target, file, site.line, site.primitive)
    }
  }

  for (const { file, code } of rustEntries) {
    if (isTestOrHelper(file)) continue
    for (const site of parseNovelJsonWriteTargetsFromRustSource(
      code,
      file,
      rustConstants,
      rustSharedFns,
      rustVariantFields,
    )) {
      recordSite(site.target, file, site.line, site.primitive)
    }
  }

  const violations = []
  for (const target of [...observed.keys()].sort()) {
    const byFile = observed.get(target)
    const writers = [...byFile.keys()].sort()
    const allowed = allowlist[target]
    if (!allowed) {
      for (const w of writers) {
        const sites = [...byFile.get(w)].join(", ")
        violations.push(`未登记的 .novel JSON 写入目标 ${target} ← ${w} (${sites})`)
      }
      continue
    }
    const allowedSet = new Set(allowed)
    for (const w of writers) {
      if (!allowedSet.has(w)) {
        const sites = [...byFile.get(w)].join(", ")
        violations.push(
          `越权写入 ${target} ← ${w} (${sites})；允许写入者仅限: ${[...allowedSet].sort().join(", ")}`,
        )
      }
    }
  }

  return { ok: violations.length === 0, observed, violations, details: violations }
}

// ── Check #16: .novel/status.json 单写入口与阻塞字段读写闭环 ──────────────────────

export const WORKFLOW_DRAFT_TOOLS_SOURCE_FILES = [
  "lib/mcp/workflow-draft-tools.ts",
  "lib/mcp/workflow-draft-shared.ts",
  "lib/mcp/workflow-next-tool.ts",
  "lib/mcp/workflow-next-outline-boundary.ts",
  "lib/mcp/draft-patch-tool.ts",
  "lib/mcp/draft-record-review-tool.ts",
  "lib/mcp/workflow-settle-arc-tool.ts",
]

export function loadWorkflowDraftToolsSource(srcRoot = SRC) {
  return WORKFLOW_DRAFT_TOOLS_SOURCE_FILES.map((relPath) =>
    readFileSync(join(srcRoot, relPath), "utf8"),
  ).join("\n")
}

export const STATUS_DIRECT_WRITE_ALLOWLIST = new Set(["src/lib/novel/novel-session-status.ts"])
export const STATUS_REQUIRED_BLOCKING_FIELDS = [
  "arc_settlement_completed",
  "book_completed",
  "external_draft_states",
  "external_draft_revisions",
  "draft_auto_arm",
  "decision_gates",
  "draft",
  "status",
  "current_task",
  "canon_migration",
]
export const STATUS_TELEMETRY_EXCLUDED_FIELDS = new Set([
  "avoid_ai_summary",
  "llm_cache_telemetry",
  "stage_metrics",
  "dimension_results",
])
export const STATUS_OPTIONAL_CONFIG_EXCLUDED_FIELDS = new Set([
  "review_interval",
  "last_global_review_chapter",
  "pending_rewrites",
  "route_shell_mode",
  "anti_ai_mode",
])

function extractNovelSessionStatusDeclaredFields(statusContractSource) {
  const stripped = stripComments(statusContractSource)
  const ifaceMatch = stripped.match(/\bexport\s+interface\s+NovelSessionStatus\s*\{/)
  if (!ifaceMatch) return null
  const openBrace = stripped.indexOf("{", ifaceMatch.index)
  const closeBrace = findMatchingClose(stripped, openBrace, "{", "}")
  if (closeBrace === -1) return null
  const body = stripped.slice(openBrace + 1, closeBrace)
  const fields = new Set()
  let depth = 0
  for (const line of body.split(/\r?\n/)) {
    if (depth === 0) {
      const m = line.match(/^\s*([a-z][a-z_0-9]*)\s*\??\s*:/)
      if (m) fields.add(m[1])
    }
    for (const ch of line) {
      if (ch === "{") depth++
      else if (ch === "}") depth = Math.max(0, depth - 1)
    }
  }
  return fields
}

export function collectWorkflowStatusReads(source) {
  const stripped = stripComments(source)
  const masked = maskTsLiteralsPreservingOffsets(stripped)
  const reads = new Set()
  const addField = (field) => {
    if (field && /^[a-z][a-z_0-9]*$/.test(field)) reads.add(field)
  }

  // 1) 点号与可选链访问：`status.field` / `status?.field`
  for (const m of masked.matchAll(/(?<![./\w$])status(?:\s*\?)?\.\s*([a-z][a-z_0-9]*)\b/g)) {
    addField(m[1])
  }

  // 2) 方括号字符串属性访问：`status["field"]` / `status?.["field"]`
  for (const m of masked.matchAll(/(?<![./\w$])status(?:\s*\?\.)?\s*\[/g)) {
    const openBracket = m.index + m[0].length - 1
    const closeBracket = findMatchingClose(stripped, openBracket, "[", "]")
    if (closeBracket === -1) continue
    const keyLit = unquoteSimpleLiteral(stripped.slice(openBracket + 1, closeBracket).trim())
    if (keyLit && !keyLit.includes("${")) addField(keyLit)
  }

  // 3) 解构读取：`const { a, b: alias } = status` / `const { a } = status ?? {}` / `({ a } = status || {})`
  const destructLeadRe = /(?:^|[;\n,(])\s*(?:const|let|var)?\s*\{/g
  for (const m of masked.matchAll(destructLeadRe)) {
    const openBrace = masked.indexOf("{", m.index)
    if (openBrace === -1) continue
    const closeBrace = findMatchingClose(masked, openBrace, "{", "}")
    if (closeBrace === -1) continue

    let cursor = skipWsAndComments(masked, closeBrace + 1)
    if (masked[cursor] === ":") {
      cursor = findTopLevelAssignEq(masked, cursor)
    } else if (masked[cursor] === "=" && masked[cursor + 1] !== "=" && masked[cursor + 1] !== ">") {
      // ok
    } else {
      cursor = -1
    }
    if (cursor === -1) continue

    const rhsStart = skipWsAndComments(stripped, cursor + 1)
    const rhsEnd = scanTsExprEnd(stripped, rhsStart)
    let rhs = unwrapOuterParens(stripped.slice(rhsStart, rhsEnd).trim())
    rhs = rhs.replace(/^await\s+/, "")
    rhs = unwrapOuterParens(rhs)

    const isDirectStatusRhs =
      /^(?:\(*\s*)?status\b(?:\s*!)?(?:\s+as\s+[A-Za-z_$][\w$.<>[\]| ]*)?\s*(?:$|;|\?\?|\|\|)/.test(
        rhs,
      ) && !/^(?:\(*\s*)?status\s*(?:\?\.|\.|\[)/.test(rhs)
    if (!isDirectStatusRhs) continue

    const destructBody = stripped.slice(openBrace + 1, closeBrace)
    for (const rawItem of splitTopLevelCommas(destructBody)) {
      const item = rawItem.trim()
      if (!item || item.startsWith("...")) continue
      const quoted = item.match(/^(?:\[\s*([^\]\s]+)\s*\]|(["'`][^"'`]+["'`]))\s*:/)
      if (quoted) {
        const keyLit = unquoteSimpleLiteral((quoted[1] ?? quoted[2]).trim())
        if (keyLit && !keyLit.includes("${")) addField(keyLit)
        continue
      }
      const keyMatch = item.match(/^([a-z][a-z_0-9]*)\s*(?:$|:|=)/)
      if (keyMatch) addField(keyMatch[1])
    }
  }

  return reads
}

/** 剥离多行/单行 `z.*(...)` Zod schema 链（单趟空白替换，保持行列对齐）。 */
function stripZodSchemasPreservingOffsets(code) {
  if (!/(?<![.\w$])z(?=\s*(?:\r?\n\s*)?\.)/.test(code)) return code
  const masked = maskTsLiteralsPreservingOffsets(code)
  const spans = []
  const zodHeadRe = /(?<![.\w$])z(?=\s*(?:\r?\n\s*)?\.)/g
  let m
  while ((m = zodHeadRe.exec(masked)) !== null) {
    let i = m.index + 1
    let advanced = false
    while (i < code.length) {
      const afterWs = skipWsAndComments(code, i)
      if (code[afterWs] !== ".") break
      const identMatch = code.slice(afterWs + 1).match(/^[A-Za-z_$][A-Za-z0-9_$]*/)
      if (!identMatch) break
      let afterIdent = skipWsAndComments(code, afterWs + 1 + identMatch[0].length)
      if (code[afterIdent] === "<") {
        const afterGeneric = skipBalancedAngleBrackets(code, afterIdent)
        if (afterGeneric !== -1) afterIdent = skipWsAndComments(code, afterGeneric)
      }
      if (code[afterIdent] !== "(") {
        i = afterWs + 1 + identMatch[0].length
        advanced = true
        break
      }
      const closeParen = findMatchingClose(code, afterIdent, "(", ")")
      if (closeParen === -1) {
        i = code.length
        advanced = true
        break
      }
      i = closeParen + 1
      advanced = true
    }
    if (advanced) {
      spans.push([m.index, i])
      zodHeadRe.lastIndex = i
    }
  }
  return replaceSpansWithSpacesPreservingNewlines(code, spans)
}

const EXCLUDED_STATUS_HELPER_FN_RE =
  /^(?:build(?:Next|Lifecycle)Status|validate\w*Status\w*|parse\w*Status\w*|load\w*Status\w*|read\w*Status\w*|decode\w*Status\w*|deserialize\w*Status\w*)$/

function isPassiveStatusPassthroughValue(fieldName, valExpr) {
  const cleaned = unwrapOuterParens(valExpr.trim())
  const re = new RegExp(
    `^(?:prev|current|existing|base|raw|parsed|status|existingStatus|existingRecord)\\??\\.${fieldName}(?:\\s*(?:\\?\\?|\\|\\|)\\s*(?:overrides\\??\\.${fieldName}|(?:prev|current|existing|base|raw|parsed|status|existingStatus)\\??\\.${fieldName}|false|true|null|undefined|""|''|\\[\\]|\\{\\}))*$`,
  )
  return re.test(cleaned)
}

function unwrapJsonStringifyArg(expr) {
  const cleaned = unwrapOuterParens(expr.trim())
  const m = cleaned.match(/^JSON\.stringify\s*\(/)
  if (!m) return null
  const openIdx = m[0].length - 1
  const closeIdx = findMatchingClose(cleaned, openIdx, "(", ")")
  if (closeIdx === -1) return null
  const args = splitTopLevelCommas(cleaned.slice(openIdx + 1, closeIdx))
  return args[0]?.trim() ?? null
}

function findEnclosingFn(fns, pos) {
  let best = null
  for (const fn of fns.values()) {
    if (pos >= fn.bodyStart && pos <= fn.end) {
      if (!best || fn.end - fn.bodyStart < best.end - best.bodyStart) best = fn
    }
  }
  return best
}

function findLocalVarInitsInScope(scopeCode, varName) {
  const masked = maskTsLiteralsPreservingOffsets(scopeCode)
  const inits = []
  const re = new RegExp(`\\b(?:const|let|var)\\s+${varName}\\b`, "g")
  for (const m of masked.matchAll(re)) {
    const eqIdx = findTopLevelAssignEq(scopeCode, m.index + m[0].length)
    if (eqIdx === -1) continue
    const rhsStart = skipWsAndComments(scopeCode, eqIdx + 1)
    const rhsEnd = scanTsExprEnd(scopeCode, rhsStart)
    const rhs = scopeCode.slice(rhsStart, rhsEnd).trim()
    if (rhs) inits.push(rhs)
  }
  const assignRe = new RegExp(`(?<![.\\w$])${varName}\\s*=(?!=|>)`, "g")
  for (const m of masked.matchAll(assignRe)) {
    const prevSlice = masked.slice(Math.max(0, m.index - 24), m.index)
    if (/\b(?:const|let|var)\s*$/.test(prevSlice)) continue
    const eqIdx = scopeCode.indexOf("=", m.index + varName.length)
    const rhsStart = skipWsAndComments(scopeCode, eqIdx + 1)
    const rhsEnd = scanTsExprEnd(scopeCode, rhsStart)
    const rhs = scopeCode.slice(rhsStart, rhsEnd).trim()
    if (rhs) inits.push(rhs)
  }
  return inits
}

function parseInlineCallbackArg(rawArg) {
  const cleaned = unwrapOuterParens(rawArg.trim())
  let cursor = 0
  if (cleaned.startsWith("async") && /\s/.test(cleaned[5] ?? "")) {
    cursor = skipWsAndComments(cleaned, 5)
  }
  if (cleaned.slice(cursor).startsWith("function") && !/[A-Za-z0-9_$]/.test(cleaned[cursor + 8] ?? "")) {
    let c = skipWsAndComments(cleaned, cursor + 8)
    const optName = cleaned.slice(c).match(/^[A-Za-z_$][A-Za-z0-9_$]*/)
    if (optName) c = skipWsAndComments(cleaned, c + optName[0].length)
    if (cleaned[c] === "<") {
      const after = skipBalancedAngleBrackets(cleaned, c)
      if (after === -1) return null
      c = skipWsAndComments(cleaned, after)
    }
    if (cleaned[c] !== "(") return null
    const closeParen = findMatchingClose(cleaned, c, "(", ")")
    if (closeParen === -1) return null
    const loc = findFunctionArrowOrBody(cleaned, closeParen + 1)
    if (!loc || loc.kind !== "brace") return null
    const closeBrace = findMatchingClose(cleaned, loc.idx, "{", "}")
    if (closeBrace === -1) return null
    const body = cleaned.slice(loc.idx + 1, closeBrace)
    return { params: parseTsParamList(cleaned.slice(c + 1, closeParen)), body, rets: extractReturnExpressions(body) }
  }

  let params = null
  let afterParams = -1
  if (cleaned[cursor] === "<") {
    const after = skipBalancedAngleBrackets(cleaned, cursor)
    if (after === -1) return null
    cursor = skipWsAndComments(cleaned, after)
  }
  if (cleaned[cursor] === "(") {
    const closeParen = findMatchingClose(cleaned, cursor, "(", ")")
    if (closeParen === -1) return null
    params = parseTsParamList(cleaned.slice(cursor + 1, closeParen))
    afterParams = closeParen + 1
  } else {
    const single = cleaned.slice(cursor).match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*=>/)
    if (single) {
      params = [single[1]]
      afterParams = cursor + single[1].length
    }
  }
  if (!params || afterParams === -1) return null
  const loc = findFunctionArrowOrBody(cleaned, afterParams)
  if (!loc || loc.kind !== "arrow") return null
  const bodyStart = skipWsAndComments(cleaned, loc.idx + 2)
  if (cleaned[bodyStart] === "{") {
    const closeBrace = findMatchingClose(cleaned, bodyStart, "{", "}")
    if (closeBrace === -1) return null
    const body = cleaned.slice(bodyStart + 1, closeBrace)
    return { params, body, rets: extractReturnExpressions(body) }
  }
  const body = cleaned.slice(bodyStart).trim()
  return { params, body, rets: body ? [body] : [] }
}

/**
 * 收集全仓非测试 TS 生产代码中真实 `.novel/status.json` 状态变更写盘路径所写入的顶层字段集合：
 * - 严格从真实落盘入口（`updateNovelSessionStatus` / `updateSessionStatus` / `saveNovelSessionStatus`
 *   / `writeNovelSessionStatusUnlocked` / `persistCheckpointBase*` / `commitDraftAndStatusBatch` 及 `.novel/status.json`
 *   直接写文件调用）出发；
 * - 显式排除 Zod schema（含多行链式 `z\n  .union(...)`）、TS `interface`/`type` 块、`validateAndBackfillNovelSessionStatus`
 *   反序列化回填、`buildNextStatus`/`buildLifecycleStatus` 内部透传体，以及无关文件中的孤立对象字面量。
 */
function collectActiveWrittenStatusFields(tsEntries, precomputed = null) {
  const tsConstants = precomputed?.tsConstants ?? collectTsExportedNovelConstants(tsEntries)
  const tsPathFns = precomputed?.tsPathFns ?? collectTsExportedPathFns(tsEntries, tsConstants)
  const statusWriteLinesByFile = precomputed?.statusWriteLinesByFile ?? null
  const entryByFile = new Map()
  const seedHintRe =
    /\b(?:updateNovelSessionStatus|updateSessionStatus|saveNovelSessionStatus|writeNovelSessionStatusUnlocked|persistCheckpointBase|persistCheckpointBaseWithinLock|commitDraftAndStatusBatch|persistDeepChapterCheckpointWithinLock|completeDeepChapterSessionWithinLock)\b/

  for (const { file, code } of tsEntries) {
    if (isTestOrHelper(file) || /(?:^|\/)__mocks__\//.test(file)) continue
    entryByFile.set(file.replace(/\\/g, "/"), code)
  }

  // 仅对 status.json 直写者/状态变更调用者及其导入/再导出闭包做深解析，避免全仓 1100+ UI 文件重复解析
  const closureFiles = new Set()
  const queue = []
  for (const [normFile, code] of entryByFile.entries()) {
    const isSeed =
      (statusWriteLinesByFile ? (statusWriteLinesByFile.get(normFile)?.size ?? 0) > 0 : /(?:writeFile|writeText|copyFile)/.test(code)) ||
      seedHintRe.test(code)
    if (isSeed) {
      closureFiles.add(normFile)
      queue.push(normFile)
    }
  }
  while (queue.length > 0) {
    const curFile = queue.shift()
    const code = entryByFile.get(curFile)
    if (!code) continue
    for (const m of code.matchAll(/\b(?:import|export)\s+(?:\{[^}]*\}|\*)\s*from\s*["']([^"']+)["']/g)) {
      const targetFile = resolveTsModulePath(curFile, m[1], entryByFile)
      if (targetFile && !closureFiles.has(targetFile)) {
        closureFiles.add(targetFile)
        queue.push(targetFile)
      }
    }
  }

  const units = new Map()
  for (const normFile of closureFiles) {
    const code = entryByFile.get(normFile)
    if (!code) continue
    const stripped = stripComments(code)
    const runtimeCode = stripTsInterfaceAndTypeBlocks(stripped)
    const noSchemas = stripZodSchemasPreservingOffsets(runtimeCode)
    const masked = maskTsLiteralsPreservingOffsets(noSchemas)
    const fns = parseTsFunctionBodies(noSchemas)
    const { imports, namedReexports, starReexports, localReexports } = collectModuleImportsAndReexports(
      noSchemas,
      masked,
    )
    const directFns = new Map()
    for (const [fnName, fnDef] of fns.entries()) {
      if (fnDef.isExported) directFns.set(fnName, fnDef)
    }
    for (const { orig, alias } of localReexports) {
      if (fns.has(orig)) directFns.set(alias, fns.get(orig))
    }
    units.set(normFile, {
      file: normFile,
      code,
      stripped,
      noSchemas,
      masked,
      fns,
      directFns,
      imports,
      namedReexports,
      starReexports,
      importedFns: new Map(),
    })
  }

  const exportedFnMemo = new Map()
  const resolveUnitExportedFns = (file, visited = new Set()) => {
    if (exportedFnMemo.has(file)) return exportedFnMemo.get(file)
    const unit = units.get(file)
    if (!unit || visited.has(file)) return new Map()
    const nextVisited = new Set(visited)
    nextVisited.add(file)
    const out = new Map()
    for (const [k, fn] of unit.directFns.entries()) out.set(k, { fn, unit })
    for (const spec of unit.starReexports) {
      const target = resolveTsModulePath(file, spec, entryByFile)
      if (!target) continue
      for (const [k, v] of resolveUnitExportedFns(target, nextVisited).entries()) {
        if (!out.has(k)) out.set(k, v)
      }
    }
    for (const { specs, fromSpec } of unit.namedReexports) {
      const target = resolveTsModulePath(file, fromSpec, entryByFile)
      if (!target) continue
      const sub = resolveUnitExportedFns(target, nextVisited)
      for (const { orig, alias } of specs) {
        if (sub.has(orig)) out.set(alias, sub.get(orig))
      }
    }
    exportedFnMemo.set(file, out)
    return out
  }

  for (const unit of units.values()) {
    for (const { specs, fromSpec } of unit.imports) {
      const targetFile = resolveTsModulePath(unit.file, fromSpec, entryByFile)
      if (!targetFile) continue
      const exported = resolveUnitExportedFns(targetFile)
      for (const { orig, alias } of specs) {
        if (exported.has(orig)) unit.importedFns.set(alias, exported.get(orig))
      }
    }
  }

  const writtenFields = new Set()

  const collectDotWritesOnVar = (scopeCode, varName, unit = null) => {
    if (!varName) return
    const scopeMasked = maskTsLiteralsPreservingOffsets(scopeCode)
    const re = new RegExp(`(?<![.\\w$])${varName}\\.([a-z][a-z_0-9]*)\\s*=(?!=|>)`, "g")
    for (const m of scopeMasked.matchAll(re)) {
      writtenFields.add(m[1])
    }
    const assignRe = new RegExp(`\\bObject\\.assign\\s*\\(\\s*${varName}\\s*,`, "g")
    for (const m of scopeMasked.matchAll(assignRe)) {
      const openIdx = scopeCode.indexOf("(", m.index)
      const call = extractTsCallArgList(scopeCode, openIdx)
      if (call) {
        for (const arg of call.args.slice(1)) {
          collectFromStatusExpr(arg, scopeCode, unit, new Set(), 1)
        }
      }
    }
  }

  const resolveHelperFn = (fnName, unit) => {
    if (!unit || EXCLUDED_STATUS_HELPER_FN_RE.test(fnName)) return null
    if (unit.fns.has(fnName)) return { fn: unit.fns.get(fnName), unit }
    if (unit.importedFns.has(fnName)) return unit.importedFns.get(fnName)
    return null
  }

  const collectFromStatusExpr = (rawExpr, scopeCode, unit, visited = new Set(), depth = 0) => {
    if (!rawExpr || depth > 5) return
    let cleaned = unwrapOuterParens(rawExpr.trim())
      .replace(/\s+as\s+[A-Za-z_$][\w$.<>[\]| ]*$/, "")
      .replace(/!+$/, "")
      .trim()
    cleaned = unwrapOuterParens(cleaned)
    if (!cleaned) return

    const cond = splitTopLevelConditional(cleaned)
    if (cond) {
      collectFromStatusExpr(cond.whenTrue, scopeCode, unit, visited, depth + 1)
      collectFromStatusExpr(cond.whenFalse, scopeCode, unit, visited, depth + 1)
      return
    }

    if (cleaned.startsWith("{") && cleaned.endsWith("}")) {
      const inner = cleaned.slice(1, -1)
      for (const rawItem of splitTopLevelCommas(inner)) {
        const item = rawItem.trim()
        if (!item) continue
        if (item.startsWith("...")) {
          const spreadExpr = unwrapOuterParens(item.slice(3).trim())
          const spreadCond = splitTopLevelConditional(spreadExpr)
          if (spreadCond) {
            collectFromStatusExpr(spreadCond.whenTrue, scopeCode, unit, visited, depth + 1)
            collectFromStatusExpr(spreadCond.whenFalse, scopeCode, unit, visited, depth + 1)
            continue
          }
          const andMatch = spreadExpr.match(/^[\s\S]+?&&\s*(\{[\s\S]*\})$/)
          if (andMatch) {
            collectFromStatusExpr(andMatch[1], scopeCode, unit, visited, depth + 1)
            continue
          }
          if (!/^(?:prev|current|existing|base|raw|parsed|status|existingStatus|overrides)\b/.test(spreadExpr)) {
            collectFromStatusExpr(spreadExpr, scopeCode, unit, visited, depth + 1)
          }
          continue
        }

        const colonIdx = (() => {
          let dp = 0
          let db = 0
          let dc = 0
          for (let i = 0; i < item.length; i += 1) {
            const c = item[i]
            if (c === '"' || c === "'") {
              i = skipQuotedString(item, i) - 1
              continue
            }
            if (c === "`") {
              i = skipTemplateLiteral(item, i) - 1
              continue
            }
            if (c === "(") dp += 1
            else if (c === ")") dp = Math.max(0, dp - 1)
            else if (c === "[") db += 1
            else if (c === "]") db = Math.max(0, db - 1)
            else if (c === "{") dc += 1
            else if (c === "}") dc = Math.max(0, dc - 1)
            else if (c === ":" && dp === 0 && db === 0 && dc === 0) return i
          }
          return -1
        })()

        if (colonIdx !== -1) {
          const key = item.slice(0, colonIdx).trim()
          const val = item.slice(colonIdx + 1).trim()
          if (/^[a-z][a-z_0-9]*$/.test(key) && !isPassiveStatusPassthroughValue(key, val)) {
            writtenFields.add(key)
          }
        } else if (/^[a-z][a-z_0-9]*$/.test(item)) {
          writtenFields.add(item)
        }
      }
      return
    }

    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(cleaned)) {
      if (scopeCode) {
        collectDotWritesOnVar(scopeCode, cleaned)
        for (const initExpr of findLocalVarInitsInScope(scopeCode, cleaned)) {
          const initKey = `${unit?.file ?? "<scope>"}::var::${cleaned}::${initExpr.slice(0, 40)}`
          if (visited.has(initKey)) continue
          const nextVisited = new Set(visited)
          nextVisited.add(initKey)
          collectFromStatusExpr(initExpr, scopeCode, unit, nextVisited, depth + 1)
        }
      }
      return
    }

    const callHead = cleaned.match(/^(?:await\s+)?([A-Za-z_$][A-Za-z0-9_$]*)/)
    if (callHead && cleaned.endsWith(")")) {
      let openIdx = skipWsAndComments(cleaned, callHead[0].length)
      if (cleaned[openIdx] === "<") {
        const afterGeneric = skipBalancedAngleBrackets(cleaned, openIdx)
        openIdx = afterGeneric !== -1 ? skipWsAndComments(cleaned, afterGeneric) : -1
      }
      const closeIdx =
        openIdx !== -1 && cleaned[openIdx] === "(" ? findMatchingClose(cleaned, openIdx, "(", ")") : -1
      if (closeIdx === cleaned.length - 1) {
        const fnName = callHead[1]
        const args = splitTopLevelCommas(cleaned.slice(openIdx + 1, closeIdx))

        // `buildNextStatus` / `buildLifecycleStatus` 仅审计调用处主动传入的 `overrides`（及其非透传初创基座）
        if (fnName === "buildNextStatus" || fnName === "buildLifecycleStatus") {
          if (args[1]) collectFromStatusExpr(args[1], scopeCode, unit, visited, depth + 1)
          if (args[0] && /^\s*(?:\{|createBaseStatus\s*\()/.test(args[0])) {
            collectFromStatusExpr(args[0], scopeCode, unit, visited, depth + 1)
          }
          return
        }

        const resolved = resolveHelperFn(fnName, unit)
        if (resolved) {
          const { fn, unit: fnUnit } = resolved
          const fnKey = `${fnUnit.file}::fn::${fn.name}`
          if (!visited.has(fnKey)) {
            const nextVisited = new Set(visited)
            nextVisited.add(fnKey)
            if (fn.params[0]) collectDotWritesOnVar(fn.body, fn.params[0], fnUnit)
            for (const retExpr of fn.rets) {
              collectFromStatusExpr(retExpr, fn.body, fnUnit, nextVisited, depth + 1)
            }
          }
        }
      }
    }
  }

  const collectFromCallback = (rawArg, enclosingBody, unit) => {
    const trimmed = rawArg.trim()
    const cb = parseInlineCallbackArg(trimmed)
    if (cb) {
      if (cb.params[0]) collectDotWritesOnVar(cb.body, cb.params[0])
      for (const retExpr of cb.rets) {
        collectFromStatusExpr(retExpr, cb.body, unit, new Set(), 0)
      }
      return
    }
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmed)) {
      const resolved = resolveHelperFn(trimmed, unit)
      if (resolved) {
        if (resolved.fn.params[0]) collectDotWritesOnVar(resolved.fn.body, resolved.fn.params[0])
        for (const retExpr of resolved.fn.rets) {
          collectFromStatusExpr(retExpr, resolved.fn.body, resolved.unit, new Set(), 0)
        }
      } else if (enclosingBody) {
        for (const initExpr of findLocalVarInitsInScope(enclosingBody, trimmed)) {
          const varCb = parseInlineCallbackArg(initExpr)
          if (varCb) {
            if (varCb.params[0]) collectDotWritesOnVar(varCb.body, varCb.params[0])
            for (const retExpr of varCb.rets) {
              collectFromStatusExpr(retExpr, varCb.body, unit, new Set(), 0)
            }
          }
        }
      }
    }
  }

  // 推断直接落盘 `.novel/status.json` 的包裹函数的状态参数位（如 `saveNovelSessionStatus(pp, status)` / `commitDraftAndStatusBatch`）
  const saverParamMap = new Map([
    ["saveNovelSessionStatus", 1],
    ["writeNovelSessionStatusUnlocked", 1],
    ["persistCheckpointBase", 2],
    ["persistCheckpointBaseWithinLock", 2],
  ])
  const mutatorFnNames = new Set([
    "updateNovelSessionStatus",
    "updateSessionStatus",
    "persistDeepChapterCheckpointWithinLock",
    "completeDeepChapterSessionWithinLock",
  ])

  for (const unit of units.values()) {
    const statusWriteLines = statusWriteLinesByFile
      ? statusWriteLinesByFile.get(unit.file) ?? new Set()
      : new Set(
          parseNovelJsonWriteTargetsFromTsSource(unit.code, unit.file, tsConstants, tsPathFns)
            .filter((s) => s.target === ".novel/status.json")
            .map((s) => s.line),
        )

    if (statusWriteLines.size > 0) {
      for (const m of unit.masked.matchAll(/\b(writeFileAtomic|writeFilesAtomic|writeTextFile|writeFileSync|writeFile)\s*\(/g)) {
        const line = lineNumberAt(unit.noSchemas, m.index)
        if (!statusWriteLines.has(line)) continue
        const openIdx = unit.noSchemas.indexOf("(", m.index)
        const call = extractTsCallArgList(unit.noSchemas, openIdx)
        if (!call) continue
        const enc = findEnclosingFn(unit.fns, m.index)
        const scopeCode = enc ? enc.body : unit.noSchemas

        const contentArgs = []
        if (m[1] === "writeFilesAtomic") {
          const arg0 = call.args[0]?.trim() ?? ""
          if (arg0.startsWith("[")) {
            for (const pair of splitTopLevelCommas(arg0.slice(1, arg0.lastIndexOf("]")))) {
              const p = pair.trim()
              if (p.startsWith("[") && p.endsWith("]")) {
                const pairItems = splitTopLevelCommas(p.slice(1, -1))
                if (pairItems[1]) contentArgs.push(pairItems[1].trim())
              }
            }
          } else {
            const nearSlice = unit.noSchemas.slice(Math.max(0, m.index - 1500), m.index)
            for (const cm of nearSlice.matchAll(/\bcontent\s*:\s*([^,\n}]+)/g)) {
              contentArgs.push(cm[1].trim())
            }
          }
        } else if (call.args[1]) {
          contentArgs.push(call.args[1].trim())
        }

        for (const contentExpr of contentArgs) {
          const payload = unwrapJsonStringifyArg(contentExpr) ?? contentExpr
          collectFromStatusExpr(payload, scopeCode, unit, new Set(), 0)
          if (enc && !EXCLUDED_STATUS_HELPER_FN_RE.test(enc.name)) {
            const pIdx = enc.params.indexOf(payload)
            if (pIdx !== -1 && !saverParamMap.has(enc.name)) {
              saverParamMap.set(enc.name, pIdx)
            }
          }
        }
      }
    }
  }

  // 反向传播转发给已识别状态保存函数的薄封装（如 `persistCheckpointBaseWithinLock` -> `commitDraftAndStatusBatch`）
  for (let pass = 0; pass < 3; pass += 1) {
    let added = false
    const saverNames = [...saverParamMap.keys()]
    const re = new RegExp(`\\b(${saverNames.join("|")})\\s*\\(`, "g")
    for (const unit of units.values()) {
      for (const fn of unit.fns.values()) {
        if (EXCLUDED_STATUS_HELPER_FN_RE.test(fn.name)) continue
        const fnMasked = maskTsLiteralsPreservingOffsets(fn.body)
        for (const m of fnMasked.matchAll(re)) {
          const openIdx = fn.body.indexOf("(", m.index)
          const call = extractTsCallArgList(fn.body, openIdx)
          const targetIdx = saverParamMap.get(m[1])
          const passed = call?.args[targetIdx]?.trim()
          const pIdx = passed ? fn.params.indexOf(passed) : -1
          if (pIdx !== -1 && !saverParamMap.has(fn.name)) {
            saverParamMap.set(fn.name, pIdx)
            added = true
          }
        }
      }
    }
    if (!added) break
  }

  // 扫描全部状态变更/落盘入口调用（含 `updateNovelSessionStatus` / `deps.updateSessionStatus` / `saveNovelSessionStatus` / `commitDraftAndStatusBatch` 等）
  const allEntryNames = [...new Set([...mutatorFnNames, ...saverParamMap.keys()])]
  const entryCallRe = new RegExp(`\\b(${allEntryNames.join("|")})\\s*(?:<[^>]*>)?\\s*\\(`, "g")

  for (const unit of units.values()) {
    for (const m of unit.masked.matchAll(entryCallRe)) {
      const fnName = m[1]
      const prefix = unit.masked.slice(Math.max(0, m.index - 24), m.index)
      if (/\b(?:function|async\s+function|import)\s*$/.test(prefix)) continue
      if (fnName === "updateSessionStatus" && !/\b(?:deps|io|ctx)\.\s*$/.test(prefix) && !unit.code.includes("NovelSessionStatus")) {
        continue
      }
      const openIdx = unit.noSchemas.indexOf("(", m.index + fnName.length)
      if (openIdx === -1) continue
      const call = extractTsCallArgList(unit.noSchemas, openIdx)
      if (!call) continue
      const afterParen = skipWsAndComments(unit.noSchemas, call.closeIdx + 1)
      if (unit.noSchemas[afterParen] === "{") continue

      const enc = findEnclosingFn(unit.fns, m.index)
      const scopeCode = enc ? enc.body : unit.noSchemas

      if (mutatorFnNames.has(fnName)) {
        for (const arg of call.args) {
          collectFromCallback(arg, scopeCode, unit)
        }
      } else {
        const paramIdx = saverParamMap.get(fnName)
        const targetArg = paramIdx !== undefined ? call.args[paramIdx] : null
        if (targetArg) {
          collectFromStatusExpr(targetArg, scopeCode, unit, new Set(), 0)
        }
      }
    }
  }

  return writtenFields
}

function hasActiveStatusFieldWriterInTs(tsEntries, field, precomputedFields = null) {
  return (precomputedFields ?? collectActiveWrittenStatusFields(tsEntries)).has(field)
}

/**
 * 校验 Check #16：
 * 1) 生产 TS 仅 `novel-session-status.ts` 可直接落盘 `.novel/status.json`；
 * 2) `workflow-draft-tools.ts` / `control-kernel.ts` 读取的阻塞级 `status.*` 字段
 *    必须在 `NovelSessionStatus` 上声明且在非测试 TS 代码中存在活跃写者；
 * 3) 属于 `STATUS_OPTIONAL_CONFIG_EXCLUDED_FIELDS` 的读取字段仍须已在 `NovelSessionStatus` 接口上声明。
 */
export function validateStatusJsonClosure({
  tsEntries,
  statusContractSource,
  workflowDraftToolsSource,
  controlKernelSource,
}) {
  const violations = []
  const tsConstants = collectTsExportedNovelConstants(tsEntries)
  const tsPathFns = collectTsExportedPathFns(tsEntries, tsConstants)
  const statusWriteLinesByFile = new Map()
  let sawCanonicalWriter = false

  for (const { file, code } of tsEntries) {
    if (isTestOrHelper(file) || /(?:^|\/)__mocks__\//.test(file)) continue
    const normFile = file.replace(/\\/g, "/")
    for (const site of parseNovelJsonWriteTargetsFromTsSource(code, file, tsConstants, tsPathFns)) {
      if (site.target === ".novel/status.json" || site.target === ".novel/status.corrupt-*.json") {
        if (site.target === ".novel/status.json") {
          let lines = statusWriteLinesByFile.get(normFile)
          if (!lines) {
            lines = new Set()
            statusWriteLinesByFile.set(normFile, lines)
          }
          lines.add(site.line)
        }
        if (STATUS_DIRECT_WRITE_ALLOWLIST.has(file)) {
          sawCanonicalWriter = true
        } else {
          violations.push(
            `禁止绕过 novel-session-status.ts 直写 ${site.target}：${file}:${site.line} (${site.primitive})`,
          )
        }
      }
    }
  }
  if (!sawCanonicalWriter) {
    violations.push("未检测到 src/lib/novel/novel-session-status.ts 对 .novel/status.json 的写入口")
  }

  const declaredFields = extractNovelSessionStatusDeclaredFields(statusContractSource)
  if (!declaredFields) {
    violations.push("无法从 novel-session-status.ts 解析 NovelSessionStatus 接口声明")
    return { ok: false, checkedFields: [], violations, details: violations }
  }

  const workflowReadFields = new Set([
    ...collectWorkflowStatusReads(workflowDraftToolsSource),
    ...collectWorkflowStatusReads(controlKernelSource),
  ])
  for (const field of [...workflowReadFields].sort()) {
    if (STATUS_OPTIONAL_CONFIG_EXCLUDED_FIELDS.has(field) && !declaredFields.has(field)) {
      violations.push(`可选配置字段 status.${field} 未在 NovelSessionStatus 接口中声明`)
    }
  }

  const readFields = new Set([...STATUS_REQUIRED_BLOCKING_FIELDS, ...workflowReadFields])
  const checkedFields = [...readFields]
    .filter((f) => !STATUS_TELEMETRY_EXCLUDED_FIELDS.has(f) && !STATUS_OPTIONAL_CONFIG_EXCLUDED_FIELDS.has(f))
    .sort()

  const activeWrittenFields = collectActiveWrittenStatusFields(tsEntries, {
    tsConstants,
    tsPathFns,
    statusWriteLinesByFile,
  })
  for (const field of checkedFields) {
    if (!declaredFields.has(field)) {
      violations.push(`阻塞字段 status.${field} 未在 NovelSessionStatus 接口中声明`)
      continue
    }
    if (!hasActiveStatusFieldWriterInTs(tsEntries, field, activeWrittenFields)) {
      violations.push(`阻塞字段 status.${field} 在非测试 TS 代码中缺少活跃写入者`)
    }
  }

  return { ok: violations.length === 0, checkedFields, violations, details: violations }
}

// ── Check #17: module-atlas Wave 4 (0/0) 棘轮阈值 ───────────────────────────────

export const ATLAS_WAVE3_RATCHET = {
  maxUnwired: 0,
  maxSpecOnly: 0,
}

/** 校验 `module-atlas.generated.json` 的统计自洽与 Wave 4 `unwired <= 0 && specOnly <= 0` 棘轮。 */
export function validateAtlasWave3Ratchet(atlas, limits = ATLAS_WAVE3_RATCHET) {
  const modules = Array.isArray(atlas?.modules) ? atlas.modules : null
  const stats = atlas?.stats && typeof atlas.stats === "object" ? atlas.stats : null
  if (!modules || !stats) {
    return {
      ok: false,
      actual: { unwired: null, specOnly: null, derivedUnwired: null, derivedSpecOnly: null },
      details: ["module-atlas 缺少有效的 modules 数组或 stats 对象"],
    }
  }

  const derivedUnwired = modules.filter((m) => !m?.r).length
  const derivedSpecOnly = modules.filter((m) => Boolean(m?.x)).length
  const details = []

  if (stats.unwired !== derivedUnwired) {
    details.push(`stats.unwired=${stats.unwired} 与实测未接线模块数 ${derivedUnwired} 不符`)
  }
  if (stats.specOnly !== derivedSpecOnly) {
    details.push(`stats.specOnly=${stats.specOnly} 与实测仅单测引用模块数 ${derivedSpecOnly} 不符`)
  }
  if (typeof stats.unwired !== "number" || stats.unwired > limits.maxUnwired) {
    details.push(`atlas Wave 4 棘轮退化：stats.unwired=${stats.unwired} > 上限 ${limits.maxUnwired}`)
  }
  if (typeof stats.specOnly !== "number" || stats.specOnly > limits.maxSpecOnly) {
    details.push(`atlas Wave 4 棘轮退化：stats.specOnly=${stats.specOnly} > 上限 ${limits.maxSpecOnly}`)
  }

  return {
    ok: details.length === 0,
    actual: {
      unwired: stats.unwired,
      specOnly: stats.specOnly,
      derivedUnwired,
      derivedSpecOnly,
    },
    details,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}
