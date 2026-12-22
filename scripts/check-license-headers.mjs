#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors
/**
 * check-license-headers.mjs — 源码许可证与版权文件头防回归守卫（ADR-005 / MOD-08）。
 *
 * 校验两条不可逆合规红线（扫描前 25 行注释）：
 *   1. `1fcac3ac` 分叉基点之前的历史继承文件，除显式洁净室整文件重写白名单
 *      （`extension/popup.js`，ADR-005 DEC-R4）外，严禁出现 `MIT` 许可头。
 *   2. 全仓全部受跟踪源码文件（`.ts/.tsx/.mts/.cts/.rs/.js/.mjs/.cjs`），严禁出现
 *      伪造/过期的 `2024 Niko-hub`、`Niko-hub contributors` 或 `Niko Studio Contributors` 版权头。
 *
 * 用法：
 *   node scripts/check-license-headers.mjs [--json]
 *   node scripts/check-license-headers.mjs --self-test
 */

import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

export const FORK_BASE_COMMIT = "1fcac3ac"
export const HEAD_SCAN_LINES = 25
export const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".rs", ".js", ".mjs", ".cjs"])
export const PRE_FORK_MIT_ALLOWLIST = new Set(["extension/popup.js"])

const MIT_HEADER_RE = /(?:SPDX-License-Identifier:\s*MIT\b|@license\s+MIT\b|\bMIT\s+Licens(?:e|ed)\b)/i
const FORBIDDEN_COPYRIGHT_RE =
  /Copyright\s*\(c\)\s*2024\s+Niko-hub|Niko-hub\s+contributors|Niko\s+Studio\s+Contributors/i

function normalizeRelPath(relPath) {
  return String(relPath).split("\\").join("/")
}

/**
 * 提取文件前 `maxLines` 行中属于注释的行（`//`、`///`、`//!` 或 `/* ... *\/` 块注释内），
 * 返回 `[{ lineNumber, text }]`。仅检查注释可避免单测/守卫脚本自身的正则或字符串字面量误报。
 */
export function extractHeaderCommentLines(source, maxLines = HEAD_SCAN_LINES) {
  const lines = String(source ?? "").split(/\r?\n/).slice(0, maxLines)
  const commentLines = []
  let inBlockComment = false

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    const trimmed = raw.trim()

    if (inBlockComment) {
      commentLines.push({ lineNumber: i + 1, text: raw })
      if (trimmed.includes("*/")) {
        inBlockComment = false
      }
      continue
    }

    if (trimmed.startsWith("//")) {
      commentLines.push({ lineNumber: i + 1, text: raw })
      continue
    }

    if (trimmed.startsWith("/*")) {
      commentLines.push({ lineNumber: i + 1, text: raw })
      const closeIdx = trimmed.indexOf("*/", 2)
      if (closeIdx === -1) {
        inBlockComment = true
      }
    }
  }

  return commentLines
}

/**
 * 检查单个源码文件的前 `maxLines` 行文件头是否触犯合规规则。
 */
export function inspectFileHeader({
  relPath,
  content,
  isPreFork,
  allowlist = PRE_FORK_MIT_ALLOWLIST,
  maxLines = HEAD_SCAN_LINES,
}) {
  const normPath = normalizeRelPath(relPath)
  const isAllowlisted = allowlist.has(normPath)
  const commentLines = extractHeaderCommentLines(content, maxLines)
  const violations = []

  for (const { lineNumber, text } of commentLines) {
    if (isPreFork && !isAllowlisted && MIT_HEADER_RE.test(text)) {
      violations.push({
        file: normPath,
        rule: "pre-fork-mit-header",
        line: lineNumber,
        snippet: text.trim(),
        message: `${normPath}:${lineNumber} 属于 ${FORK_BASE_COMMIT} 分叉前历史继承文件，禁止声明 MIT 许可头（应使用 SPDX-License-Identifier: GPL-3.0-only）`,
      })
    }

    if (FORBIDDEN_COPYRIGHT_RE.test(text)) {
      violations.push({
        file: normPath,
        rule: "forbidden-copyright-header",
        line: lineNumber,
        snippet: text.trim(),
        message: `${normPath}:${lineNumber} 包含已废止的历史版权头（禁止 2024 Niko-hub / Niko-hub contributors / Niko Studio Contributors）`,
      })
    }
  }

  return violations
}

/**
 * 纯函数校验入口：对给定的 `{ relPath, content }[]` 文件列表与 `preForkFiles` 集合执行批量校验。
 */
export function validateLicenseHeaders({
  files,
  preForkFiles,
  allowlist = PRE_FORK_MIT_ALLOWLIST,
  maxLines = HEAD_SCAN_LINES,
}) {
  const preForkSet = preForkFiles instanceof Set ? preForkFiles : new Set(preForkFiles)
  const allowSet = allowlist instanceof Set ? allowlist : new Set(allowlist)
  const violations = []
  let preForkCount = 0
  let allowlistedCount = 0

  const sortedFiles = [...files].sort((a, b) =>
    normalizeRelPath(a.relPath).localeCompare(normalizeRelPath(b.relPath)),
  )

  for (const entry of sortedFiles) {
    const normPath = normalizeRelPath(entry.relPath)
    const isPreFork = preForkSet.has(normPath)
    if (isPreFork) {
      preForkCount += 1
      if (allowSet.has(normPath)) {
        allowlistedCount += 1
      }
    }
    const fileViolations = inspectFileHeader({
      relPath: normPath,
      content: entry.content,
      isPreFork,
      allowlist: allowSet,
      maxLines,
    })
    violations.push(...fileViolations)
  }

  const details =
    violations.length > 0
      ? violations.map((v) => v.message)
      : [
          `许可证文件头守卫通过：扫描 ${sortedFiles.length} 个源码文件（分叉前继承 ${preForkCount}，白名单 ${allowlistedCount}），0 处违规`,
        ]

  return {
    ok: violations.length === 0,
    summary: {
      scannedCount: sortedFiles.length,
      preForkCount,
      allowlistedCount,
      violationCount: violations.length,
    },
    violations,
    details,
  }
}

function readGitLines(rootDir, args) {
  const out = execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
  return out
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map(normalizeRelPath)
}

/**
 * 在真实仓库或测试根目录上执行许可证文件头防回归检查。
 */
export function runLicenseHeadersCheck(rootDir = DEFAULT_ROOT, options = {}) {
  const allowlist = options.allowlist ?? PRE_FORK_MIT_ALLOWLIST
  const maxLines = options.maxLines ?? HEAD_SCAN_LINES
  const forkBaseCommit = options.forkBaseCommit ?? FORK_BASE_COMMIT

  let preForkFiles
  try {
    if (options.preForkFiles) {
      preForkFiles = new Set([...options.preForkFiles].map(normalizeRelPath))
    } else {
      preForkFiles = new Set(readGitLines(rootDir, ["ls-tree", "-r", "--name-only", forkBaseCommit]))
      // 合并分叉基点后重命名迁移的目标路径，防止通过 git mv 绕过 pre-fork 合规守卫。
      const renamedTargets = readGitLines(rootDir, [
        "diff",
        "--name-only",
        "--diff-filter=R",
        "-M",
        forkBaseCommit,
        "HEAD",
      ])
      for (const target of renamedTargets) {
        preForkFiles.add(target)
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      summary: { scannedCount: 0, preForkCount: 0, allowlistedCount: 0, violationCount: 1 },
      violations: [
        {
          file: "<git>",
          rule: "git-base-unavailable",
          line: 0,
          snippet: forkBaseCommit,
          message: `无法读取分叉基点 ${forkBaseCommit} 文件清单（fail-closed）: ${msg}`,
        },
      ],
      details: [`无法读取分叉基点 ${forkBaseCommit} 文件清单（fail-closed）: ${msg}`],
    }
  }

  let trackedFiles
  try {
    trackedFiles = options.trackedFiles
      ? [...options.trackedFiles].map(normalizeRelPath)
      : readGitLines(rootDir, ["ls-files"])
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      summary: { scannedCount: 0, preForkCount: 0, allowlistedCount: 0, violationCount: 1 },
      violations: [
        {
          file: "<git>",
          rule: "git-tracked-unavailable",
          line: 0,
          snippet: "git ls-files",
          message: `无法读取受跟踪源码文件清单（fail-closed）: ${msg}`,
        },
      ],
      details: [`无法读取受跟踪源码文件清单（fail-closed）: ${msg}`],
    }
  }

  const files = []
  for (const relPath of trackedFiles) {
    const ext = path.extname(relPath).toLowerCase()
    if (!SOURCE_EXTENSIONS.has(ext)) continue
    const absPath = path.join(rootDir, relPath)
    if (!fs.existsSync(absPath)) continue
    const content = fs.readFileSync(absPath, "utf8")
    files.push({ relPath, content })
  }

  return validateLicenseHeaders({
    files,
    preForkFiles,
    allowlist,
    maxLines,
  })
}

/**
 * 内置自检：验证正常、违规与白名单分支均按预期生效。
 */
export function runSelfTest() {
  const preFork = new Set(["src/legacy.ts", "extension/popup.js"])
  const passReport = validateLicenseHeaders({
    preForkFiles: preFork,
    files: [
      { relPath: "src/legacy.ts", content: "// SPDX-License-Identifier: GPL-3.0-only\nexport const x = 1\n" },
      { relPath: "extension/popup.js", content: "// SPDX-License-Identifier: MIT\n\"use strict\";\n" },
      {
        relPath: "src/new-feature.ts",
        content: "// SPDX-License-Identifier: MIT\n// Copyright (c) 2026 Niko Buddy Contributors\nexport const y = 2\n",
      },
    ],
  })

  const failReport = validateLicenseHeaders({
    preForkFiles: preFork,
    files: [
      { relPath: "src/legacy.ts", content: "// SPDX-License-Identifier: MIT\nexport const x = 1\n" },
      {
        relPath: "src/new-bad.ts",
        content: "// Copyright (c) 2024 Niko-hub contributors. MIT License.\nexport const z = 3\n",
      },
      {
        relPath: "scripts/bad-studio.mjs",
        content: "#!/usr/bin/env node\n// SPDX-License-Identifier: MIT\n// Copyright (c) 2026 Niko Studio Contributors\n",
      },
    ],
  })

  const ok =
    passReport.ok &&
    passReport.summary.allowlistedCount === 1 &&
    !failReport.ok &&
    failReport.violations.length === 3
  return { ok, passReport, failReport }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (isDirectRun) {
  const args = new Set(process.argv.slice(2))
  if (args.has("--self-test")) {
    const res = runSelfTest()
    console.log(`[check-license-headers] self-test ok=${res.ok}`)
    process.exit(res.ok ? 0 : 1)
  }

  const report = runLicenseHeadersCheck(DEFAULT_ROOT)
  if (args.has("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    process.exit(report.ok ? 0 : 1)
  }

  const summary = `[check-license-headers] scanned=${report.summary.scannedCount} preFork=${report.summary.preForkCount} allowlisted=${report.summary.allowlistedCount} violations=${report.summary.violationCount} ok=${report.ok}`
  if (!report.ok) {
    console.error(summary)
    for (const line of report.details) {
      console.error(`  - ${line}`)
    }
    process.exit(1)
  }
  console.log(summary)
  process.exit(0)
}
