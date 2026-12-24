#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
/**
 * gen-third-party-notices.mjs — 确定性生成 THIRD-PARTY-NOTICES.txt (SEC-09)
 *
 * 读取以下仓库真源（零网络、零 cargo 子进程、零时间戳，输出 100% 确定性）：
 * 1. package.json（+ 可选 package-lock.json 补充精确锁版本与 SPDX 许可证）
 * 2. src-tauri/Cargo.toml（+ 可选 src-tauri/Cargo.lock 补充精确锁版本）
 * 3. scripts/verify-pdfium-archive.mjs（提取 pdfium-binaries 精确发布标签、Apache-2.0
 *    与预编译归档校验摘要，并附 PDFium 内嵌 Chromium / FreeType / OpenJPEG / LCMS 等归属声明）
 *
 * Usage:
 *   node scripts/gen-third-party-notices.mjs [--out <path>]
 *   node scripts/gen-third-party-notices.mjs --check [--out <path>]
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const DEFAULT_OUTPUT_NAME = "THIRD-PARTY-NOTICES.txt"

const PDFIUM_EMBEDDED_NOTICES = Object.freeze([
  {
    name: "Chromium / PDFium",
    license: "Apache-2.0 / BSD-3-Clause",
    upstream: "https://pdfium.googlesource.com/pdfium/",
    notice: "Copyright 2014 The PDFium Authors / The Chromium Authors. All rights reserved.",
  },
  {
    name: "FreeType",
    license: "FTL (FreeType License) / GPL-2.0-or-later",
    upstream: "https://freetype.org/",
    notice: "Portions of this software are copyright The FreeType Project (www.freetype.org). All rights reserved.",
  },
  {
    name: "OpenJPEG",
    license: "BSD-2-Clause",
    upstream: "https://www.openjpeg.org/",
    notice: "Copyright (c) 2002-2014 Universite catholique de Louvain (UCL) and OpenJPEG Contributors.",
  },
  {
    name: "Little CMS (LCMS / lcms2)",
    license: "MIT",
    upstream: "https://www.littlecms.com/",
    notice: "Copyright (c) 1998-2024 Marti Maria Saguer. Permission granted under the MIT License.",
  },
  {
    name: "libjpeg-turbo",
    license: "IJG / BSD-3-Clause / Zlib",
    upstream: "https://libjpeg-turbo.org/",
    notice: "Copyright (c) The libjpeg-turbo Project and the Independent JPEG Group (IJG).",
  },
  {
    name: "libpng",
    license: "libpng-2.0",
    upstream: "http://www.libpng.org/pub/png/libpng.html",
    notice: "Copyright (c) PNG Reference Library Authors.",
  },
  {
    name: "zlib",
    license: "Zlib",
    upstream: "https://zlib.net/",
    notice: "Copyright (c) 1995-2024 Jean-loup Gailly and Mark Adler.",
  },
  {
    name: "Anti-Grain Geometry (AGG)",
    license: "BSD-3-Clause / MIT",
    upstream: "https://sourceforge.net/projects/agg/",
    notice: "Copyright (c) 2002-2005 Maxim Shemanarev (McSeem).",
  },
])

function compareAscii(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function stripTomlInlineComment(line) {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === "\\" && inDouble) {
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      continue
    }
    if (ch === "#" && !inSingle && !inDouble) {
      return line.slice(0, i)
    }
  }
  return line
}

function isRuntimeCargoDepsSection(section) {
  if (section === "dependencies") return true
  return /^target\.[^.]+\.dependencies$/.test(section) || /^target\.'[^']+'\.dependencies$/.test(section)
}

function extractInlineVersion(rawValue) {
  const strMatch = rawValue.match(/^["']([^"']+)["']$/)
  if (strMatch) return strMatch[1]
  const verMatch = rawValue.match(/\bversion\s*=\s*["']([^"']+)["']/)
  return verMatch ? verMatch[1] : "*"
}

function extractTargetLabel(section) {
  if (section === "dependencies") return null
  const match = section.match(/^target\.(?:'([^']+)'|"([^"]+)"|([^.]+))\.dependencies$/)
  return match ? (match[1] || match[2] || match[3]) : null
}

/**
 * 解析 Cargo.toml 中的直接生产依赖（[dependencies] 与 [target.*.dependencies]）。
 */
export function parseCargoTomlDependencies(tomlText) {
  const byName = new Map()
  let currentSection = ""
  const lines = String(tomlText).replace(/\r\n/g, "\n").split("\n")

  for (const rawLine of lines) {
    const cleaned = stripTomlInlineComment(rawLine).trim()
    if (!cleaned) continue

    const sectionMatch = cleaned.match(/^\[([^\]]+)\]$/)
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim()
      continue
    }

    if (!isRuntimeCargoDepsSection(currentSection)) continue

    const eqIdx = cleaned.indexOf("=")
    if (eqIdx <= 0) continue

    const name = cleaned.slice(0, eqIdx).trim().replace(/^["']|["']$/g, "")
    const rawValue = cleaned.slice(eqIdx + 1).trim()
    if (!name || !rawValue) continue

    const spec = extractInlineVersion(rawValue)
    const optional = /\boptional\s*=\s*true\b/.test(rawValue)
    const target = extractTargetLabel(currentSection)
    const existing = byName.get(name)
    if (!existing) {
      byName.set(name, { name, spec, optional, target })
    }
  }

  return [...byName.values()].sort((a, b) => compareAscii(a.name, b.name))
}

/**
 * 解析 Cargo.lock 中各 crate 的锁定版本集合（返回 Map<crateName, string[]>）。
 */
export function parseCargoLockVersions(lockText) {
  const versions = new Map()
  const lines = String(lockText).replace(/\r\n/g, "\n").split("\n")
  let inPkg = false
  let pkgName = ""
  let pkgVersion = ""

  const flush = () => {
    if (!pkgName || !pkgVersion) return
    const list = versions.get(pkgName) ?? []
    if (!list.includes(pkgVersion)) list.push(pkgVersion)
    versions.set(pkgName, list)
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line === "[[package]]") {
      flush()
      inPkg = true
      pkgName = ""
      pkgVersion = ""
      continue
    }
    if (!inPkg) continue
    const nameMatch = line.match(/^name\s*=\s*"([^"]+)"$/)
    if (nameMatch) {
      pkgName = nameMatch[1]
      continue
    }
    const verMatch = line.match(/^version\s*=\s*"([^"]+)"$/)
    if (verMatch) {
      pkgVersion = verMatch[1]
    }
  }
  flush()

  for (const [k, list] of versions.entries()) {
    list.sort(compareAscii)
    versions.set(k, list)
  }
  return versions
}

/**
 * 解析 verify-pdfium-archive.mjs 中的单一真源元数据（版本号、许可证与 SHA-256 摘要）。
 */
export function parsePdfiumMetadata(verifyScriptText) {
  const text = String(verifyScriptText)
  const tagMatch = text.match(/export\s+const\s+PDFIUM_RELEASE_TAG\s*=\s*["']([^"']+)["']/)
  const licenseMatch = text.match(/export\s+const\s+PDFIUM_LICENSE\s*=\s*["']([^"']+)["']/)
  const winDllMatch = text.match(/export\s+const\s+PDFIUM_WINDOWS_DLL_SHA256\s*=\s*["']([0-9a-f]{64})["']/)
  if (!tagMatch || !licenseMatch) {
    throw new Error("Failed to extract PDFIUM_RELEASE_TAG or PDFIUM_LICENSE from scripts/verify-pdfium-archive.mjs")
  }

  const archiveEntries = []
  const archiveRegex = /["'](pdfium-[^"']+\.tgz)["']\s*:\s*["']([0-9a-f]{64})["']/g
  let match = archiveRegex.exec(text)
  while (match !== null) {
    archiveEntries.push({ asset: match[1], sha256: match[2] })
    match = archiveRegex.exec(text)
  }
  archiveEntries.sort((a, b) => compareAscii(a.asset, b.asset))

  return {
    releaseTag: tagMatch[1],
    license: licenseMatch[1],
    windowsDllSha256: winDllMatch ? winDllMatch[1] : null,
    archives: archiveEntries,
  }
}

function readNpmLockLookup(rootDir) {
  const lockPath = resolve(rootDir, "package-lock.json")
  if (!existsSync(lockPath)) return new Map()
  const parsed = JSON.parse(readFileSync(lockPath, "utf8"))
  const packages = parsed?.packages ?? {}
  const lookup = new Map()
  for (const [pkgKey, meta] of Object.entries(packages)) {
    if (!pkgKey.startsWith("node_modules/")) continue
    const name = pkgKey.slice("node_modules/".length)
    if (name.includes("node_modules/")) continue
    if (!meta || typeof meta !== "object") continue
    lookup.set(name, {
      version: typeof meta.version === "string" ? meta.version : null,
      license: typeof meta.license === "string" ? meta.license : null,
    })
  }
  return lookup
}

function collectNpmDependencies(pkgJson, npmLockLookup) {
  const deps = pkgJson?.dependencies ?? {}
  return Object.keys(deps)
    .sort(compareAscii)
    .map((name) => {
      const locked = npmLockLookup.get(name)
      return {
        name,
        spec: String(deps[name]),
        lockedVersion: locked?.version ?? null,
        license: locked?.license ?? null,
      }
    })
}

function collectCargoDependencies(rootDir) {
  const cargoTomlPath = resolve(rootDir, "src-tauri/Cargo.toml")
  if (!existsSync(cargoTomlPath)) {
    throw new Error(`Cargo.toml not found: ${cargoTomlPath}`)
  }
  const direct = parseCargoTomlDependencies(readFileSync(cargoTomlPath, "utf8"))
  const cargoLockPath = resolve(rootDir, "src-tauri/Cargo.lock")
  const lockVersions = existsSync(cargoLockPath)
    ? parseCargoLockVersions(readFileSync(cargoLockPath, "utf8"))
    : new Map()

  return direct.map((dep) => ({
    ...dep,
    lockedVersions: lockVersions.get(dep.name) ?? [],
  }))
}

function formatNpmLine(dep) {
  const verPart = dep.lockedVersion ? `${dep.lockedVersion} (range: ${dep.spec})` : dep.spec
  const licensePart = dep.license ? ` | License: ${dep.license}` : ""
  return `- ${dep.name} @ ${verPart}${licensePart}`
}

function formatCargoLine(dep) {
  const verPart = dep.lockedVersions.length > 0
    ? `${dep.lockedVersions.join(", ")} (range: ${dep.spec})`
    : dep.spec
  const notes = []
  if (dep.target) notes.push(`target: ${dep.target}`)
  if (dep.optional) notes.push("optional")
  const suffix = notes.length > 0 ? ` [${notes.join(", ")}]` : ""
  return `- ${dep.name} @ ${verPart}${suffix}`
}

/**
 * 确定性生成 THIRD-PARTY-NOTICES.txt 全文（仅 LF 换行，无时间戳）。
 */
export function generateThirdPartyNotices(rootDir = DEFAULT_ROOT) {
  const absRoot = resolve(rootDir)
  const pkgPath = resolve(absRoot, "package.json")
  const verifyPdfiumPath = resolve(absRoot, "scripts/verify-pdfium-archive.mjs")

  if (!existsSync(pkgPath)) {
    throw new Error(`package.json not found: ${pkgPath}`)
  }
  if (!existsSync(verifyPdfiumPath)) {
    throw new Error(`verify-pdfium-archive.mjs not found: ${verifyPdfiumPath}`)
  }

  const pkgJson = JSON.parse(readFileSync(pkgPath, "utf8"))
  const npmLockLookup = readNpmLockLookup(absRoot)
  const npmDeps = collectNpmDependencies(pkgJson, npmLockLookup)
  const cargoDeps = collectCargoDependencies(absRoot)
  const pdfium = parsePdfiumMetadata(readFileSync(verifyPdfiumPath, "utf8"))

  const lines = [
    "================================================================================",
    "Niko Buddy — Third-Party Software Notices and Attribution",
    "================================================================================",
    "",
    `Application: ${pkgJson.name ?? "niko-buddy"} ${pkgJson.version ?? "0.0.0"}`,
    `Application License: ${pkgJson.license ?? "GPL-3.0-only"} (see accompanying LICENSE file)`,
    "Generator: scripts/gen-third-party-notices.mjs (deterministic; regenerate via node scripts/gen-third-party-notices.mjs)",
    "",
    "This distribution incorporates or bundles third-party open-source software",
    "components. Each component remains subject to its respective license terms and",
    "copyright notices summarized below.",
    "",
    "--------------------------------------------------------------------------------",
    "1. Bundled Prebuilt Native Library: PDFium (bblanchon/pdfium-binaries)",
    "--------------------------------------------------------------------------------",
    `Component: pdfium-binaries`,
    `Release Tag: ${pdfium.releaseTag}`,
    `License: ${pdfium.license}`,
    "Upstream Sources:",
    "  - https://pdfium.googlesource.com/pdfium/",
    "  - https://github.com/bblanchon/pdfium-binaries",
    ...(pdfium.windowsDllSha256
      ? [`Pinned Windows x64 pdfium.dll SHA-256: ${pdfium.windowsDllSha256}`]
      : []),
    ...(pdfium.archives.length > 0
      ? [
          "Pinned Release Archive SHA-256 Digests:",
          ...pdfium.archives.map((entry) => `  - ${entry.asset}: ${entry.sha256}`),
        ]
      : []),
    "",
    "Apache License 2.0 Notice (PDFium):",
    "  Licensed under the Apache License, Version 2.0 (the \"License\");",
    "  you may not use this file except in compliance with the License.",
    "  You may obtain a copy of the License at:",
    "    http://www.apache.org/licenses/LICENSE-2.0",
    "  Unless required by applicable law or agreed to in writing, software",
    "  distributed under the License is distributed on an \"AS IS\" BASIS,",
    "  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.",
    "",
    "PDFium Embedded Third-Party Attributions:",
    ...PDFIUM_EMBEDDED_NOTICES.flatMap((item) => [
      `  * ${item.name} (${item.license})`,
      `    Upstream: ${item.upstream}`,
      `    Notice: ${item.notice}`,
    ]),
    "",
    "--------------------------------------------------------------------------------",
    `2. Frontend / JavaScript Runtime Dependencies (package.json, ${npmDeps.length} direct packages)`,
    "--------------------------------------------------------------------------------",
    ...npmDeps.map(formatNpmLine),
    "",
    "--------------------------------------------------------------------------------",
    `3. Desktop / Rust Runtime Dependencies (src-tauri/Cargo.toml, ${cargoDeps.length} direct crates)`,
    "--------------------------------------------------------------------------------",
    ...cargoDeps.map(formatCargoLine),
    "",
    "--------------------------------------------------------------------------------",
    "4. License Compliance & Source Offer",
    "--------------------------------------------------------------------------------",
    "The complete GPL-3.0-only license text for Niko Buddy is distributed alongside",
    "this file in LICENSE. For full transitive dependency inventories, refer to the",
    "repository package-lock.json, src-tauri/Cargo.lock, and SPDX SBOM artifacts.",
    "",
  ]

  return lines.join("\n")
}

function findFirstDiffLine(expected, actual) {
  const expLines = expected.split("\n")
  const actLines = actual.split("\n")
  const limit = Math.max(expLines.length, actLines.length)
  for (let i = 0; i < limit; i += 1) {
    if (expLines[i] !== actLines[i]) {
      return { line: i + 1, expected: expLines[i] ?? "<EOF>", actual: actLines[i] ?? "<EOF>" }
    }
  }
  return null
}

/**
 * CLI 入口（支持 `--check` 与 `--out <path>`）。
 */
export function runGenThirdPartyNoticesCli({
  argv = process.argv.slice(2),
  rootDir = DEFAULT_ROOT,
  log = console.log,
  error = console.error,
} = {}) {
  const checkOnly = argv.includes("--check")
  const outIdx = argv.indexOf("--out")
  const outArg = outIdx >= 0 ? argv[outIdx + 1] : undefined
  if (outIdx >= 0 && (!outArg || outArg.startsWith("--"))) {
    error("[gen-third-party-notices] --out requires a file path argument")
    return 1
  }

  const absRoot = resolve(rootDir)
  const outPath = resolve(absRoot, outArg ?? DEFAULT_OUTPUT_NAME)

  let generated
  try {
    generated = generateThirdPartyNotices(absRoot)
  } catch (err) {
    error(`[gen-third-party-notices] generation failed: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }

  if (checkOnly) {
    if (!existsSync(outPath)) {
      error(`[gen-third-party-notices] FAIL: missing ${outPath}. Run: node scripts/gen-third-party-notices.mjs`)
      return 1
    }
    const existing = readFileSync(outPath, "utf8").replace(/\r\n/g, "\n")
    if (existing !== generated) {
      const diff = findFirstDiffLine(generated, existing)
      error(
        `[gen-third-party-notices] FAIL: ${outPath} is out of date` +
          (diff ? ` (first diff at line ${diff.line}: expected ${JSON.stringify(diff.expected)}, got ${JSON.stringify(diff.actual)})` : "") +
          ". Run: node scripts/gen-third-party-notices.mjs",
      )
      return 1
    }
    log(`[gen-third-party-notices] OK: ${outPath} is up to date (${generated.length} chars)`)
    return 0
  }

  try {
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, generated, "utf8")
  } catch (err) {
    error(`[gen-third-party-notices] failed to write ${outPath}: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }

  log(`[gen-third-party-notices] wrote ${outPath} (${generated.length} chars)`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const code = runGenThirdPartyNoticesCli()
  if (code !== 0) process.exit(code)
}
