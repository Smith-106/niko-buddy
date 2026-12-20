// SPDX-License-Identifier: MIT
// 运行时依赖幽灵检查门禁：验证 package.json 中每个 dependencies 均在 src/ 生产代码中存在真实导入。

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// 纯 CSS / 字体等隐式加载资产允许列表（保持最小集合）
const IMPLICIT_ASSET_ALLOWLIST = new Set([
  "@fontsource-variable/geist",
  "tw-animate-css",
])

function walkSourceFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue
      walkSourceFiles(full, out)
      continue
    }
    if (!/\.(ts|tsx|css)$/.test(entry.name)) continue
    if (/\.(spec|test)\.(ts|tsx)$/.test(entry.name)) continue
    if (entry.name.endsWith(".generated.json")) continue
    out.push(full)
  }
  return out
}

export function runGhostDepsCheck(rootDir = DEFAULT_ROOT) {
  const pkgPath = path.join(rootDir, "package.json")
  const srcDir = path.join(rootDir, "src")
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"))
  const deps = Object.keys(pkg.dependencies ?? {}).sort()
  const files = walkSourceFiles(srcDir)
  const corpus = files.map((f) => fs.readFileSync(f, "utf8")).join("\n")

  const ghosts = []
  for (const dep of deps) {
    if (IMPLICIT_ASSET_ALLOWLIST.has(dep)) continue
    const escaped = dep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const importRe = new RegExp(
      `(?:from\\s+["']${escaped}(?:/[^"']*)?["']|import\\s*\\(\\s*["']${escaped}(?:/[^"']*)?["']\\s*\\)|import\\s+["']${escaped}(?:/[^"']*)?["']|@import\\s+["']${escaped}(?:/[^"']*)?["'])`,
    )
    if (!importRe.test(corpus)) {
      ghosts.push(dep)
    }
  }

  return {
    ok: ghosts.length === 0,
    summary: {
      totalDeps: deps.length,
      scannedFiles: files.length,
      ghostCount: ghosts.length,
    },
    ghosts,
    details: ghosts.length > 0
      ? [`发现幽灵依赖 (${ghosts.length}): ${ghosts.join(", ")}`]
      : [`幽灵依赖检查通过：dependencies 共 ${deps.length} 项，扫描 ${files.length} 个源码文件，0 幽灵依赖`],
  }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isDirectRun) {
  const report = runGhostDepsCheck(DEFAULT_ROOT)
  const summary = `[check-ghost-deps] totalDeps=${report.summary.totalDeps} scannedFiles=${report.summary.scannedFiles} ghostCount=${report.summary.ghostCount}`
  if (!report.ok) {
    console.error(`${summary} ghosts=${report.ghosts.join(", ")}`)
    process.exit(1)
  }
  console.log(`${summary} ok=true`)
}
