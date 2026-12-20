#!/usr/bin/env node
/**
 * check-ux-guards.mjs — UX / A11y 与确认框一致性守卫（#20）
 *
 * 规则（仅扫描非测试源码与 index.html）：
 *   1. 非测试 src/ 下 TS/TSX 源码（排除 .d.ts / .spec. / .test. / .bench. / test-helpers / __tests__）：
 *      禁止 `window.confirm(` 与裸 `confirm(`（需统一走 `@/lib/confirm-dialog` 异步 `requestConfirm`）。
 *   2. 非测试 src/components/ui/ 下 TS/TSX 原语：
 *      禁止残留 `data-[state=`（Base UI 使用 `data-[open]` / `data-[closed]` / `data-[checked]`）。
 *   3. `index.html`：
 *      必须显式声明 `<html ... lang="zh-CN">`。
 *
 * 用法：
 *   node scripts/check-ux-guards.mjs [--json]
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const EXCLUDED_DIRS = new Set(["node_modules", ".git", "target", "dist"])

const toPosixRel = (rootDir, absPath) => relative(rootDir, absPath).split("\\").join("/")

export function isUxGuardTargetFile(relPath) {
  const norm = String(relPath).split("\\").join("/")
  if (!/\.(ts|tsx)$/.test(norm)) return false
  if (/\.d\.ts$/.test(norm)) return false
  if (/\.(spec|test|bench)\.[cm]?[jt]sx?$/.test(norm)) return false
  if (/(?:^|\/)(?:test-helpers|__tests__)\//.test(norm)) return false
  return true
}

function walkTsFiles(dir, rootDir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    if (EXCLUDED_DIRS.has(entry)) continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      walkTsFiles(full, rootDir, out)
    } else {
      const relPath = toPosixRel(rootDir, full)
      if (isUxGuardTargetFile(relPath)) {
        out.push({ relPath, content: readFileSync(full, "utf8") })
      }
    }
  }
  return out
}

/**
 * 词法级剥离 JS/TS 注释（并可选剥离字符串/模板字面量静态段），
 * 等长保留换行符以保持 1-based 行号精确对应；单/双引号遇到未转义换行即退出以兼容 TSX 文本撇号。
 */
export function stripJsSource(source, { stripStrings = true } = {}) {
  const out = []
  const n = source.length
  let i = 0
  // 记录模板插值 `${ ... }` 的大括号嵌套栈
  const templateBraceStack = []

  while (i < n) {
    const ch = source[i]
    const next = source[i + 1]

    // 1. 若处于模板插值内部且遇到配对闭合 `}`，切回模板文本扫描
    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1] += 1
        out.push(ch)
        i += 1
        continue
      }
      if (ch === "}") {
        const top = templateBraceStack[templateBraceStack.length - 1] - 1
        if (top === 0) {
          templateBraceStack.pop()
          out.push(ch)
          i += 1
          // 续扫模板文本段直至下一个 `${` 或关闭反引号
          while (i < n) {
            const tc = source[i]
            if (tc === "\\" && i + 1 < n) {
              const esc = source[i + 1]
              out.push(stripStrings ? " " : tc)
              out.push(esc === "\n" ? "\n" : stripStrings ? " " : esc)
              i += 2
              continue
            }
            if (tc === "$" && source[i + 1] === "{") {
              templateBraceStack.push(1)
              out.push("${")
              i += 2
              break
            }
            if (tc === "`") {
              out.push(stripStrings ? " " : tc)
              i += 1
              break
            }
            out.push(tc === "\n" ? "\n" : stripStrings ? " " : tc)
            i += 1
          }
          continue
        }
        templateBraceStack[templateBraceStack.length - 1] = top
        out.push(ch)
        i += 1
        continue
      }
    }

    // 2. 行注释 `//`
    if (ch === "/" && next === "/") {
      out.push("  ")
      i += 2
      while (i < n && source[i] !== "\n") {
        out.push(" ")
        i += 1
      }
      continue
    }

    // 3. 块注释 `/* ... */`
    if (ch === "/" && next === "*") {
      out.push("  ")
      i += 2
      while (i < n) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out.push("  ")
          i += 2
          break
        }
        out.push(source[i] === "\n" ? "\n" : " ")
        i += 1
      }
      continue
    }

    // 4. 单/双引号字符串字面量
    if (ch === "'" || ch === '"') {
      const quote = ch
      out.push(stripStrings ? " " : ch)
      i += 1
      while (i < n) {
        const sc = source[i]
        if (sc === "\n") {
          out.push("\n")
          i += 1
          break
        }
        if (sc === "\\" && i + 1 < n) {
          const esc = source[i + 1]
          out.push(stripStrings ? " " : sc)
          out.push(esc === "\n" ? "\n" : stripStrings ? " " : esc)
          i += 2
          continue
        }
        if (sc === quote) {
          out.push(stripStrings ? " " : sc)
          i += 1
          break
        }
        out.push(stripStrings ? " " : sc)
        i += 1
      }
      continue
    }

    // 5. 模板字面量 `` `...` ``
    if (ch === "`") {
      out.push(stripStrings ? " " : ch)
      i += 1
      while (i < n) {
        const tc = source[i]
        if (tc === "\\" && i + 1 < n) {
          const esc = source[i + 1]
          out.push(stripStrings ? " " : tc)
          out.push(esc === "\n" ? "\n" : stripStrings ? " " : esc)
          i += 2
          continue
        }
        if (tc === "$" && source[i + 1] === "{") {
          templateBraceStack.push(1)
          out.push("${")
          i += 2
          break
        }
        if (tc === "`") {
          out.push(stripStrings ? " " : tc)
          i += 1
          break
        }
        out.push(tc === "\n" ? "\n" : stripStrings ? " " : tc)
        i += 1
      }
      continue
    }

    out.push(ch)
    i += 1
  }

  return out.join("")
}

const CONFIRM_CALL_RE = /window\.confirm\s*\(|(?<![.\w$])confirm\s*\(/
const DATA_STATE_RE = /data-\[state=/
const HTML_LANG_ZH_CN_RE = /<html\b[^>]*\blang="zh-CN"/
const HAND_ROLLED_ARIA_MODAL_RE = /\baria-modal\s*=\s*["']true["']/
const HAND_ROLLED_ARIA_MODAL_ALLOWLIST = new Set([
  "src/components/ui/dialog.tsx",
  "src/components/lock/AppLockOverlay.tsx",
  "src/components/layout/preview-cognition-overlays.tsx",
])

/**
 * 纯校验函数：检查确认框调用、Base UI `data-[state=` 残留、手写 `aria-modal="true"` 棘轮与 `index.html` 语言属性。
 */
export function validateUxGuards({ srcEntries = [], uiEntries = [], indexHtml = "" }) {
  const details = []
  let scannedSrcFiles = 0
  let scannedUiFiles = 0
  let handRolledAriaModalCount = 0

  for (const entry of [...srcEntries].sort((a, b) => a.relPath.localeCompare(b.relPath))) {
    if (!isUxGuardTargetFile(entry.relPath)) continue
    scannedSrcFiles += 1
    const stripped = stripJsSource(entry.content, { stripStrings: true })
    const lines = stripped.split("\n")
    for (let idx = 0; idx < lines.length; idx += 1) {
      if (CONFIRM_CALL_RE.test(lines[idx])) {
        details.push(
          `禁止原生阻塞确认框 (${entry.relPath}:${idx + 1})：请改用 @/lib/confirm-dialog 的 requestConfirm()`,
        )
      }
    }
    if (!HAND_ROLLED_ARIA_MODAL_ALLOWLIST.has(entry.relPath)) {
      const noComments = stripJsSource(entry.content, { stripStrings: false })
      const rawLines = noComments.split("\n")
      for (let idx = 0; idx < rawLines.length; idx += 1) {
        if (HAND_ROLLED_ARIA_MODAL_RE.test(rawLines[idx]) && !/\[role="dialog"\]\[aria-modal="true"\]/.test(rawLines[idx])) {
          handRolledAriaModalCount += 1
          details.push(
            `禁止新增手写模态弹窗 aria-modal="true" (${entry.relPath}:${idx + 1})：请复用 @/components/ui/dialog 的 Base UI <Dialog>`,
          )
        }
      }
    }
  }

  for (const entry of [...uiEntries].sort((a, b) => a.relPath.localeCompare(b.relPath))) {
    if (!isUxGuardTargetFile(entry.relPath)) continue
    scannedUiFiles += 1
    // 保留字符串字面量（className 中的 Tailwind 变体），仅剥离注释
    const noComments = stripJsSource(entry.content, { stripStrings: false })
    const lines = noComments.split("\n")
    for (let idx = 0; idx < lines.length; idx += 1) {
      if (DATA_STATE_RE.test(lines[idx])) {
        details.push(
          `Base UI 原语禁止残留 Radix 属性选择器 data-[state= (${entry.relPath}:${idx + 1})：请改用 data-[open] / data-[closed] / data-[checked]`,
        )
      }
    }
  }

  if (!HTML_LANG_ZH_CN_RE.test(indexHtml)) {
    details.push(`index.html 缺少 <html lang="zh-CN"> 声明`)
  }

  return {
    ok: details.length === 0,
    summary: {
      scannedSrcFiles,
      scannedUiFiles,
      handRolledAriaModalCount,
      htmlLangOk: HTML_LANG_ZH_CN_RE.test(indexHtml),
      violations: details.length,
    },
    details,
  }
}

export function runUxGuardsCheck(rootDir = ROOT) {
  const srcEntries = walkTsFiles(join(rootDir, "src"), rootDir)
  const uiEntries = walkTsFiles(join(rootDir, "src", "components", "ui"), rootDir)
  const indexHtmlPath = join(rootDir, "index.html")
  const indexHtml = existsSync(indexHtmlPath) ? readFileSync(indexHtmlPath, "utf8") : ""
  return validateUxGuards({ srcEntries, uiEntries, indexHtml })
}

function main(argv = process.argv.slice(2)) {
  const jsonOut = argv.includes("--json")
  const report = runUxGuardsCheck(ROOT)
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else if (report.ok) {
    process.stdout.write(
      `PASS ux/a11y-and-confirm-guards (src=${report.summary.scannedSrcFiles}, ui=${report.summary.scannedUiFiles}, html lang="zh-CN" ok)\n`,
    )
  } else {
    process.stdout.write("FAIL ux/a11y-and-confirm-guards\n")
    for (const line of report.details) process.stdout.write(`  - ${line}\n`)
  }
  return report.ok ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}
