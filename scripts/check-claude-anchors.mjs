#!/usr/bin/env node
/**
 * check-claude-anchors.mjs — `CLAUDE.md` 现行代码锚点存在性机械守卫 (D5.3)
 *
 * 提取 `CLAUDE.md` 中所有反引号包裹的仓内路径（`src/...`、`src-tauri/...`、`scripts/...`、
 * `docs/...`），自动跳过显式标注的「条件性目标锚点（当前不存在）」章节、历史归档路径
 * （`archive/...`）与已注销历史说明（如 `mod.ts`），验证全部现行锚点文件真实存在于磁盘。
 */
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const PATH_TOKEN_RE = /`((?:src|src-tauri|scripts|docs|docs-site|eval-harness)\/[A-Za-z0-9._\-{},/*]+(?:\.[A-Za-z0-9]+(?:#[^`\s]+|:\d+(?:-\d+)?)?|\/))`/g
const ALIAS_BARREL_RE = /`@\/(lib\/novel\/[A-Za-z0-9._\-{},/]+)`/g
const MARKDOWN_LINK_RE = /\[[^\]]+\]\(([^)\s]+)\)/g
const ANCHOR_DOCS = ["CLAUDE.md", "docs/ARCHITECTURE.md", "README.md"]

function expandBraceToken(token) {
  const match = token.match(/^([^{]*)\{([^}]+)\}(.*)$/)
  if (!match) return [token]
  const [, prefix, inner, suffix] = match
  return inner.split(",").flatMap((part) => expandBraceToken(`${prefix}${part.trim()}${suffix}`))
}

function normalizeAnchorPath(p) {
  return p.replace(/\\/g, "/").replace(/\/+$/, "")
}

export function extractActiveClaudeAnchors(markdown, docRel = "CLAUDE.md") {
  const lines = markdown.split(/\r?\n/)
  let inFutureTargetSection = false
  const paths = new Set()
  const aliases = new Set()
  const lineRefs = []

  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      inFutureTargetSection = line.includes("条件性目标锚点")
      continue
    }
    if (inFutureTargetSection) continue
    // 跳过“已退役/已彻底移除/自原...迁出”的历史迁移标注语境中的旧路径
    const stripped = line
      .replace(/原\s*`[^`]+`\s*(?:已退役|已归档|已迁出|已移除)/g, "")
      .replace(/自原\s*`[^`]+`\s*迁出/g, "")
      .replace(/历史阶段曾以\s*`[^`]+`/g, "")
      .replace(/former\s+[^`]*`[^`]+`/gi, "")
    PATH_TOKEN_RE.lastIndex = 0
    let m
    while ((m = PATH_TOKEN_RE.exec(stripped)) !== null) {
      const fullToken = m[1]
      const lineMatch = fullToken.match(/:(\d+)(?:-(\d+))?$/)
      const raw = fullToken.replace(/#.*$/, "").replace(/:\d+(?:-\d+)?$/, "")
      if (raw.includes("*")) continue
      for (const expanded of expandBraceToken(raw)) {
        paths.add(expanded)
        if (lineMatch) {
          const startLine = Number.parseInt(lineMatch[1], 10)
          const endLine = lineMatch[2] ? Number.parseInt(lineMatch[2], 10) : startLine
          lineRefs.push({ path: expanded, startLine, endLine, raw: fullToken })
        }
      }
    }
    ALIAS_BARREL_RE.lastIndex = 0
    let am
    while ((am = ALIAS_BARREL_RE.exec(stripped)) !== null) {
      const rawAlias = am[1].replace(/#.*$/, "")
      if (rawAlias.includes("*")) continue
      for (const expanded of expandBraceToken(rawAlias)) {
        aliases.add(`src/${expanded}`)
      }
    }
    MARKDOWN_LINK_RE.lastIndex = 0
    let lm
    while ((lm = MARKDOWN_LINK_RE.exec(stripped)) !== null) {
      const href = lm[1].split("#")[0]
      if (!href || /^(?:https?:|mailto:|#)/i.test(href)) continue
      const resolvedRel = normalizeAnchorPath(relative(ROOT, resolve(ROOT, dirname(docRel), href)))
      if (!resolvedRel || resolvedRel.startsWith("..")) continue
      paths.add(resolvedRel)
    }
  }
  return {
    paths: [...paths].sort(),
    aliases: [...aliases].sort(),
    lineRefs,
  }
}

function resolveAliasTarget(rootDir, aliasBase) {
  const candidates = [`${aliasBase}/index.ts`, `${aliasBase}.ts`, `${aliasBase}.tsx`, aliasBase]
  for (const candidate of candidates) {
    if (existsSync(join(rootDir, candidate))) return candidate
  }
  return `${aliasBase}/index.ts`
}

export function runClaudeAnchorsCheck(rootDir = ROOT) {
  const checkedPaths = new Set()
  const missing = []
  for (const docRel of ANCHOR_DOCS) {
    const docPath = join(rootDir, docRel)
    if (!existsSync(docPath)) {
      missing.push(docRel)
      continue
    }
    const { paths, aliases, lineRefs } = extractActiveClaudeAnchors(readFileSync(docPath, "utf8"), docRel)
    for (const rel of paths) {
      checkedPaths.add(rel)
      const normalized = rel.endsWith("/") ? rel.slice(0, -1) : rel
      if (!existsSync(join(rootDir, normalized))) {
        missing.push(`${docRel}: ${rel}`)
      }
    }
    const lineCountCache = new Map()
    for (const ref of lineRefs) {
      const fullPath = join(rootDir, ref.path)
      if (!existsSync(fullPath)) continue
      let totalLines = lineCountCache.get(ref.path)
      if (totalLines === undefined) {
        const content = readFileSync(fullPath, "utf8")
        totalLines = content.length === 0 ? 0 : content.replace(/\r?\n$/, "").split(/\r?\n/).length
        lineCountCache.set(ref.path, totalLines)
      }
      if (ref.startLine < 1 || ref.endLine < ref.startLine || ref.endLine > totalLines) {
        missing.push(`${docRel}: ${ref.raw} (line range out of bounds; file has ${totalLines} lines)`)
      }
    }
    for (const aliasBase of aliases) {
      const target = resolveAliasTarget(rootDir, aliasBase)
      checkedPaths.add(target)
      if (!existsSync(join(rootDir, target))) {
        missing.push(`${docRel}: ${target}`)
      }
    }
  }
  return { ok: missing.length === 0, checked: checkedPaths.size, missing }
}

export function main(argv = process.argv.slice(2), rootDir = ROOT) {
  const res = runClaudeAnchorsCheck(rootDir)
  if (argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
  } else if (res.ok) {
    console.log(`[claude-anchors] PASS: ${res.checked}/${res.checked} active doc anchors (CLAUDE.md + docs/ARCHITECTURE.md + README.md) exist on disk`)
  } else {
    console.error(`[claude-anchors] FAIL: ${res.missing.length} missing anchors:`)
    for (const m of res.missing) console.error(`  - ${m}`)
  }
  return res.ok ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}
