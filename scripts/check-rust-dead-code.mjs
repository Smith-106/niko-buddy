#!/usr/bin/env node
/**
 * check-rust-dead-code.mjs — Rust 生产源码 `allow(dead_code)` 零容忍门禁 (D5.4)
 *
 * 扫描 `src-tauri/src` 下全部 `.rs` 源码中非注释、非字符串字面量且不在 `#[cfg(test)]` 模块内的
 * `allow(dead_code)`（含 `#[allow(dead_code)]` 与 `#[cfg_attr(..., allow(dead_code))]`），
 * 强制生产代码 `allow(dead_code)` 上限为 0（测试专用辅助统一以 `#[cfg(test)]` 隔离，
 * 平台专用代码以 `#[cfg(any(unix, test))]` 表达）。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
export const MAX_RUST_ALLOW_DEAD_CODE = 0

function walkAllRsFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      walkAllRsFiles(full, out)
    } else if (entry.endsWith(".rs")) {
      out.push(full)
    }
  }
  return out
}

/**
 * 收集已被上级/同级 `.rs` 通过 `#[cfg(test)] mod <name>;` 或 `#[cfg(test)] #[path = "..."]` 声明的测试子文件，
 * 避免仅靠文件名 `*_tests.rs` / `tests.rs` 盲目豁免可能被生产编译的文件。
 */
function collectCfgTestIncludedFiles(allRsFiles) {
  const included = new Set()
  const modDeclRe = /#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z0-9_]+)\s*;/gs
  const pathAttrRe = /#\[cfg\(test\)\]\s*#\[path\s*=\s*"([^"]+)"\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z0-9_]+\s*;/gs
  const revPathAttrRe = /#\[path\s*=\s*"([^"]+)"\]\s*#\[cfg\(test\)\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z0-9_]+\s*;/gs

  for (const abs of allRsFiles) {
    const raw = readFileSync(abs, "utf8")
    if (!raw.includes("cfg(test)")) continue
    const dir = dirname(abs)
    const stem = abs.slice(dir.length + 1).replace(/\.rs$/, "")
    const stripped = stripRustLiteralsAndComments(raw)
    let m
    modDeclRe.lastIndex = 0
    while ((m = modDeclRe.exec(stripped)) !== null) {
      const modName = m[1]
      included.add(resolve(dir, `${modName}.rs`))
      included.add(resolve(dir, stem, `${modName}.rs`))
      included.add(resolve(dir, modName, "mod.rs"))
    }
    for (const re of [pathAttrRe, revPathAttrRe]) {
      re.lastIndex = 0
      while ((m = re.exec(raw)) !== null) {
        included.add(resolve(dir, m[1]))
        included.add(resolve(dir, stem, m[1]))
      }
    }
  }
  return included
}

/**
 * 字符级剥离 Rust 注释（含嵌套块注释）、普通/多行字符串、原始字符串 (`r"..."` / `r#"..."#` / `br#"..."#`)
 * 与字符字面量 (`'"'` / `'\\'`，不误判生命周期 `'a`)，保留精确换行以保持行号对齐。
 */
export function stripRustLiteralsAndComments(source) {
  let out = ""
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]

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

    // 原始字符串 r"..." / r#"..."# / br"..." / br#"..."# / cr#"..."#
    if (
      (ch === "r" || ((ch === "b" || ch === "c") && next === "r")) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1]))
    ) {
      let j = ch === "r" ? i + 1 : i + 2
      let hashes = 0
      while (j < source.length && source[j] === "#") {
        hashes += 1
        j += 1
      }
      if (source[j] === '"') {
        const closing = `"${"#".repeat(hashes)}`
        const end = source.indexOf(closing, j + 1)
        const sliceEnd = end === -1 ? source.length : end + closing.length
        for (let k = j + 1; k < sliceEnd; k += 1) {
          if (source[k] === "\n") out += "\n"
        }
        out += " "
        i = sliceEnd
        continue
      }
    }

    // 字节字符串 b"..." / c"..." 与普通字符串 "..."（支持跨行）
    if (
      ch === '"' ||
      ((ch === "b" || ch === "c") && next === '"' && (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1])))
    ) {
      i += ch === '"' ? 1 : 2
      out += " "
      while (i < source.length) {
        const c = source[i]
        if (c === "\\" && i + 1 < source.length) {
          if (source[i + 1] === "\n") out += "\n"
          i += 2
          continue
        }
        if (c === "\n") {
          out += "\n"
          i += 1
          continue
        }
        i += 1
        if (c === '"') break
      }
      continue
    }

    // 字符字面量 'x' / '"' / '\\' / '\u{...}' / b'"'（避免把生命周期 'a 误判为字面量）
    if (
      ch === "'" ||
      (ch === "b" && next === "'" && (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1])))
    ) {
      const startOffset = ch === "'" ? i : i + 1
      const charLit = source
        .slice(startOffset)
        .match(/^'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|.)|[^'\\\n\r])'/)
      if (charLit) {
        out += " "
        i = startOffset + charLit[0].length
        continue
      }
    }

    out += ch
    i += 1
  }
  return out
}

/**
 * 剥离注释与字符串/字符字面量，并裁剪 `#[cfg(test)] mod ... { ... }` 块（保留行号）。
 */
export function scanRustDeadCodeAllows(source, relPath) {
  const hits = []
  const lines = stripRustLiteralsAndComments(source).split(/\r?\n/)
  const prodLines = []
  let inTestMod = false
  let pendingTestMod = false
  let braceDepth = 0

  for (let i = 0; i < lines.length; i += 1) {
    const cleaned = lines[i]
    const trimmed = cleaned.trim()
    if (!inTestMod && /^#\[cfg\(test\)\]/.test(trimmed)) {
      if (/\bmod\s+\w+/.test(trimmed)) {
        if (trimmed.includes("{")) {
          inTestMod = true
          braceDepth = (trimmed.match(/\{/g)?.length ?? 0) - (trimmed.match(/\}/g)?.length ?? 0)
          if (braceDepth <= 0) inTestMod = false
        } else if (!trimmed.includes(";")) {
          pendingTestMod = true
        }
      } else {
        pendingTestMod = true
      }
      prodLines.push("")
      continue
    }

    if (pendingTestMod) {
      if (/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+/.test(cleaned)) {
        if (cleaned.includes("{")) {
          inTestMod = true
          pendingTestMod = false
          braceDepth = (cleaned.match(/\{/g)?.length ?? 0) - (cleaned.match(/\}/g)?.length ?? 0)
          if (braceDepth <= 0) inTestMod = false
          prodLines.push("")
          continue
        }
        if (cleaned.includes(";")) {
          pendingTestMod = false
          prodLines.push("")
          continue
        }
      } else if (!trimmed.startsWith("#[") && trimmed.length > 0) {
        pendingTestMod = false
      }
    }

    if (inTestMod) {
      braceDepth += (cleaned.match(/\{/g)?.length ?? 0) - (cleaned.match(/\}/g)?.length ?? 0)
      if (braceDepth <= 0) {
        inTestMod = false
        braceDepth = 0
      }
      prodLines.push("")
      continue
    }

    prodLines.push(cleaned)
  }

  // 全文属性扫描（支持跨行 `#[allow(...)]` / `#[expect(...)]`，覆盖 dead_code / unused / unused_* / warnings）
  const prodSource = prodLines.join("\n")
  const attrRe =
    /#!?\[[^\]]*\b(?:allow|expect)\s*\([^)]*\b(?:dead_code|unused(?:_[a-z_]+)?|warnings)\b[^)]*\)[^\]]*\]/gs
  let m
  while ((m = attrRe.exec(prodSource)) !== null) {
    const prefix = prodSource.slice(0, m.index)
    const line = prefix.split("\n").length
    hits.push({ file: relPath, line, text: m[0].replace(/\s+/g, " ").trim() })
  }
  return hits
}

export function runRustDeadCodeCheck(rootDir = ROOT) {
  const srcDir = join(rootDir, "src-tauri", "src")
  const allFiles = walkAllRsFiles(srcDir)
  const cfgTestIncluded = collectCfgTestIncludedFiles(allFiles)
  const files = allFiles.filter((abs) => !cfgTestIncluded.has(resolve(abs)))
  const hits = []
  for (const abs of files) {
    const rel = relative(rootDir, abs).split("\\").join("/")
    const content = readFileSync(abs, "utf8")
    hits.push(...scanRustDeadCodeAllows(content, rel))
  }
  return {
    ok: hits.length <= MAX_RUST_ALLOW_DEAD_CODE,
    count: hits.length,
    limit: MAX_RUST_ALLOW_DEAD_CODE,
    filesScanned: files.length,
    hits,
  }
}

export function main(argv = process.argv.slice(2), rootDir = ROOT) {
  const report = runRustDeadCodeCheck(rootDir)
  if (argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else if (report.ok) {
    console.log(
      `[rust-dead-code] PASS: ${report.count}/${report.limit} allow(dead_code) across ${report.filesScanned} Rust files`,
    )
  } else {
    console.error(
      `[rust-dead-code] FAIL: found ${report.count} allow(dead_code) (limit=${report.limit}):`,
    )
    for (const h of report.hits) {
      console.error(`  - ${h.file}:${h.line}: ${h.text}`)
    }
  }
  return report.ok ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}
