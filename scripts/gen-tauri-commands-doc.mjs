#!/usr/bin/env node
/**
 * gen-tauri-commands-doc.mjs — 生成 Tauri 命令参考文档（68 号 P2-12 / C2）
 *
 * 解析 src-tauri/src/lib.rs 的 generate_handler! 注册块 + 各命令文件的
 * #[tauri::command] 声明，输出 Markdown 签名表（命令名 / 所属模块 / 是否注册），
 * 未注册声明列为「死命令」审计项（14 号审计已知 2 个）。
 *
 * 用法：
 *   node scripts/gen-tauri-commands-doc.mjs            生成到默认仓内路径
 *   node scripts/gen-tauri-commands-doc.mjs --out <p> 生成到指定路径（兼容旧式位置参数）
 *   node scripts/gen-tauri-commands-doc.mjs --check   校验现有输出是否最新（exit 0/1，不写盘）
 *   node scripts/gen-tauri-commands-doc.mjs --check --out <p>
 *
 * 默认输出：docs/generated/tauri-commands-reference.md（本仓内，P0 B6 仓内化）
 * 同步副本：docs/niko-buddy-codex-delivery/90-tauri-commands-reference-20260907.md（hub 仓外，
 *           README.md 索引引用；单向同步：默认路径生成时若副本存在则覆写为相同内容）
 *
 * --check 语义（P0 B4）：生成到 os.tmpdir() 临时路径，与现有输出目标字节比对；
 * 生成时间行（含日期）先规范化再比较，其余字节必须一致。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, mkdtempSync, rmSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"

const DEFAULT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const TS_RE = /> 生成时间：\d{4}-\d{2}-\d{2}/g
const CMD_FILES = ["src-tauri/src/commands", "src-tauri/src"]
const ATTR_RE = /#\[tauri::command(?:\s*\(([^\]]*)\))?\]\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)/g

export function normalizeTs(s) {
  return s.replace(TS_RE, "> 生成时间：DATE")
}

/** 解析 `generate_handler![ ... ]` 内部文本，支持行注释剥离与同行逗号分隔多注册。 */
export function parseRegisteredHandlers(blockText) {
  const registered = new Map()
  for (const rawLine of blockText.split("\n")) {
    const cleanLine = rawLine.replace(/\/\/.*$/, "").trim()
    if (!cleanLine) continue
    for (const rawEntry of cleanLine.split(",")) {
      const entry = rawEntry.trim()
      if (!entry) continue
      const bare = entry.match(/^(\w+)$/)
      if (bare && bare[1] !== "generate_handler") {
        registered.set(bare[1], "lib")
        continue
      }
      const m = entry.match(/^([\w:]+)::(\w+)$/)
      if (!m) continue
      const mod = m[1].replace(/^commands::/, "")
      registered.set(m[2], mod)
    }
  }
  return registered
}

function walkRsFiles(dir, acc = []) {
  if (!existsSync(dir)) return acc
  for (const e of readdirSync(dir)) {
    const p = join(dir, e)
    if (statSync(p).isDirectory()) walkRsFiles(p, acc)
    else if (e.endsWith(".rs")) acc.push(p)
  }
  return acc
}

export function buildTauriCommandsDoc(options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_ROOT
  const today = options.today ?? new Date().toISOString().slice(0, 10)
  const libRs = readFileSync(join(rootDir, "src-tauri/src/lib.rs"), "utf8")
  const handlerMatch = libRs.match(/generate_handler!\[([\s\S]*?)\]\s*\)/)
  if (!handlerMatch) throw new Error("generate_handler! block not found in lib.rs")
  const registered = parseRegisteredHandlers(handlerMatch[1])

  // 2) 声明：跨命令文件统计 #[tauri::command]
  const declared = new Map()
  const rsFiles = []
  for (const d of CMD_FILES) walkRsFiles(join(rootDir, d), rsFiles)
  // Repo-relative forward-slash path: join() emits backslashes on Windows, and the
  // raw absolute path leaks the local machine layout into the committed doc (M0 CI fix).
  const rel = (p) => relative(rootDir, p).replaceAll("\\", "/")
  const attrRe = new RegExp(ATTR_RE.source, "g")
  const dead = []
  for (const f of rsFiles) {
    const src = readFileSync(f, "utf8")
    let m
    while ((m = attrRe.exec(src)) !== null) {
      if ((m[1] ?? "").includes("rename_all")) continue
      const name = m[2]
      if (src.slice(m.index - 400, m.index).includes("cfg(test)") || src.slice(m.index - 200, m.index).includes("#[cfg(test)]")) continue
      if (declared.has(name)) continue
      declared.set(name, rel(f))
      if (!registered.has(name)) dead.push({ name, file: rel(f) })
    }
  }

  // 3) 输出文档
  const byMod = new Map()
for (const [name, mod] of registered) {
  const list = byMod.get(mod) ?? []
  list.push(name)
  byMod.set(mod, list)
}
  const rows = [...byMod.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([mod, names]) => names.sort().map((n) => `| \`${n}\` | ${mod} | ✓ |`).join("\n"))
    .join("\n")

  const doc = `# Tauri 命令参考（自动生成）

> 生成时间：${today}（脚本 \`scripts/gen-tauri-commands-doc.mjs\`，68 号 P2-12 / C2）
> 注册数：**${registered.size}**（\`generate_handler!\` 块）；未注册声明（死命令）：**${dead.length}**

## 注册命令（${registered.size}）

| 命令 | 模块 | 注册 |
|------|------|------|
${rows}

## 死命令审计（声明未注册，${dead.length}）

${dead.map((d) => `- \`${d.name}\` — ${d.file}`).join("\n") || "（无）"}

## 再生成

\`\`\`bash
node scripts/gen-tauri-commands-doc.mjs
node scripts/gen-tauri-commands-doc.mjs --check
\`\`\`
`
  return { doc, registered, declared, dead }
}

/** 字节级首个差异位置（两个 Buffer）；相等返回 -1。 */
function firstDiffOffset(a, b) {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i
  return a.length === b.length ? -1 : n
}

export function parseCliArgs(args, defaultOut) {
  let check = false
  let outPath = defaultOut
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--check") {
      check = true
    } else if (args[i] === "--out") {
      if (i + 1 >= args.length) throw new Error("--out requires a path argument")
      outPath = args[++i]
    } else if (args[i].startsWith("--")) {
      throw new Error(`unknown option: ${args[i]}`)
    } else {
      outPath = args[i]
    }
  }
  return { check, outPath }
}

export function runGenTauriCommandsDoc(argv = process.argv.slice(2), options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_ROOT
  const outDefault = join(rootDir, "docs", "generated", "tauri-commands-reference.md")
  const outMirror = join(rootDir, "..", "docs", "niko-buddy-codex-delivery", "90-tauri-commands-reference-20260907.md")
  const { check, outPath } = parseCliArgs(argv, outDefault)
  const { doc, registered, dead } = buildTauriCommandsDoc({ rootDir, today: options.today })

  if (check) {
    if (!existsSync(outPath)) {
      console.error(`[gen-tauri-commands-doc] CHECK FAIL: target missing: ${outPath}`)
      return { exitCode: 1, registered: registered.size, dead: dead.length }
    }
    const tmpDir = mkdtempSync(join(tmpdir(), "niko-buddy-cmdoc-"))
    let fresh
    try {
      const tmpOut = join(tmpDir, "tauri-commands-reference.md")
      writeFileSync(tmpOut, doc, "utf8")
      fresh = readFileSync(tmpOut)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
    const cur = readFileSync(outPath)
    const a = Buffer.from(normalizeTs(cur.toString("utf8")), "utf8")
    const b = Buffer.from(normalizeTs(fresh.toString("utf8")), "utf8")
    const off = firstDiffOffset(a, b)
    if (off >= 0) {
      console.error(`[gen-tauri-commands-doc] CHECK FAIL: ${outPath} differs at offset ${off} (timestamp-normalized)`)
      return { exitCode: 1, registered: registered.size, dead: dead.length }
    }
    if (outPath === outDefault && existsSync(outMirror)) {
      const mirrorCur = readFileSync(outMirror)
      const mirrorA = Buffer.from(normalizeTs(mirrorCur.toString("utf8")), "utf8")
      const mirrorOff = firstDiffOffset(mirrorA, b)
      if (mirrorOff >= 0) {
        console.error(`[gen-tauri-commands-doc] CHECK FAIL: mirror ${outMirror} differs at offset ${mirrorOff} (timestamp-normalized)`)
        return { exitCode: 1, registered: registered.size, dead: dead.length }
      }
    }
    console.log(`[gen-tauri-commands-doc] CHECK PASS: ${outPath} is up to date (${cur.length} bytes)`)
    return { exitCode: 0, registered: registered.size, dead: dead.length }
  }

  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, doc, "utf8")
  console.log(`written: ${outPath} (registered=${registered.size}, dead=${dead.length})`)

  if (outPath === outDefault && existsSync(outMirror)) {
    writeFileSync(outMirror, doc, "utf8")
    console.log(`synced mirror: ${outMirror}`)
  }
  return { exitCode: 0, registered: registered.size, dead: dead.length }
}

const normEntry = (p) => (process.platform === "win32" ? p.toLowerCase() : p)
if (process.argv[1] && normEntry(resolve(process.argv[1])) === normEntry(fileURLToPath(import.meta.url))) {
  const result = runGenTauriCommandsDoc()
  process.exitCode = result.exitCode
}
