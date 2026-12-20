#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"
import {
  compareSemverTags,
  CROSS_PLATFORM_REQUIRED_AFTER_TAG,
  expectedPortableAssetName,
} from "./check-release-cadence.mjs"

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

export const README_SYNC_START = "<!-- release-sync:current:start -->"
export const README_SYNC_END = "<!-- release-sync:current:end -->"
export const DOWNLOAD_SYNC_START = "<!-- release-sync:latest:start -->"
export const DOWNLOAD_SYNC_END = "<!-- release-sync:latest:end -->"
export const DOWNLOAD_ASSETS_START = "<!-- release-sync:assets:start -->"
export const DOWNLOAD_ASSETS_END = "<!-- release-sync:assets:end -->"

export async function loadChangelogEntries(root = DEFAULT_ROOT) {
  const source = readFileSync(resolve(root, "src/lib/changelog.ts"), "utf8")
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ES2022,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`
  const mod = await import(moduleUrl)
  if (!Array.isArray(mod.ENTRIES)) {
    throw new Error("src/lib/changelog.ts 未导出 ENTRIES 数组")
  }
  return mod.ENTRIES
}

/**
 * 历史 <= v2.48.2 公开标签仅含 Windows 安装包；macOS / Linux / SBOM / SHA256SUMS
 * 随 > v2.48.2 发布标签上线（与 README.md 平台说明与 check-release-cadence.mjs 口径一致，避免 404 死链）。
 */
export function hasPublishedCrossPlatformAssets(version) {
  return compareSemverTags(`v${version}`, CROSS_PLATFORM_REQUIRED_AFTER_TAG) > 0
}

export function renderReadmeCurrentSection(entry) {
  const version = entry.version
  const portableName = expectedPortableAssetName(version)
  const installerName = `niko-buddy_${version}_windows_X64.exe`
  const macDmgName = `niko-buddy_${version}_macOS_AppleSilicon.dmg`
  const linuxAppImageName = `niko-buddy_${version}_linux_X64.AppImage`
  const bullets = (entry.highlights?.zh ?? []).slice(0, 6).map((item) => `- ${item}`)
  const crossPlatformPublished = hasPublishedCrossPlatformAssets(version)
  const assetSummary = crossPlatformPublished
    ? `Windows x64 \`${installerName}\` / 便携版 \`${portableName}\`、macOS Apple Silicon \`${macDmgName}\`、Linux x64 \`${linuxAppImageName}\`，配 \`SHA256SUMS.txt\` 与 CycloneDX SBOM`
    : `Windows x64 \`${installerName}\` / 便携版 \`${portableName}\`；macOS Apple Silicon（\`.dmg\`）与 Linux x64（\`.AppImage\`/\`.deb\`）及 \`SHA256SUMS.txt\` / CycloneDX SBOM 已接入三端发布流水线并自后续发布标签（\`> ${CROSS_PLATFORM_REQUIRED_AFTER_TAG}\`）起正式随 Release 附带`

  return [
    README_SYNC_START,
    `## v${version}（${entry.date} 发布，当前主干版本）`,
    "",
    `**当前主干版本（${entry.date} 同步）**：版本号以 \`package.json\` / \`src-tauri/tauri.conf.json\` / \`src-tauri/Cargo.toml\` 为唯一真源，实际发布产物见 [GitHub Releases](https://github.com/Smith-106/niko-buddy/releases)（${assetSummary}）。`,
    "",
    ...bullets,
    README_SYNC_END,
  ].join("\n")
}

export function applyReadmeSync(readmeText, entry) {
  const version = entry.version
  let next = readmeText.replace(
    /(https:\/\/img\.shields\.io\/badge\/version-)([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)(-blue)/g,
    `$1${version}$3`,
  )
  const section = renderReadmeCurrentSection(entry)
  const markerRe = new RegExp(`${README_SYNC_START}[\\s\\S]*?${README_SYNC_END}`)
  if (markerRe.test(next)) {
    next = next.replace(markerRe, section)
  } else {
    const legacySectionRe = /## v\d+\.\d+\.\d+[^\n]*\r?\n[\s\S]*?(?=\r?\n\*\*v\d+\.\d+\.\d+)/
    if (!legacySectionRe.test(next)) {
      throw new Error("README.md 中未找到受控同步区块或版本摘要起点")
    }
    next = next.replace(legacySectionRe, `${section}\n`)
  }
  return next
}

export function renderDownloadLatestSection(entry) {
  const version = entry.version
  const portableName = expectedPortableAssetName(version)
  const installerName = `niko-buddy_${version}_windows_X64.exe`
  const macDmgName = `niko-buddy_${version}_macOS_AppleSilicon.dmg`
  const macUpdaterName = `niko-buddy_${version}_macOS_AppleSilicon.app.tar.gz`
  const linuxAppImageName = `niko-buddy_${version}_linux_X64.AppImage`
  const linuxDebName = `niko-buddy_${version}_linux_X64.deb`
  const sbomName = `niko-buddy_${version}_sbom.cdx.json`
  const highlights = (entry.highlights?.zh ?? []).slice(0, 6).map((item) => `- ${item}`)
  const crossPlatformPublished = hasPublishedCrossPlatformAssets(version)

  const assetBullets = crossPlatformPublished
    ? [
        `- 前往 [GitHub Releases v${version}](https://github.com/Smith-106/niko-buddy/releases/tag/v${version}) 获取三平台构建资产：`,
        `  - Windows x64 安装包：\`${installerName}\`（配签名 \`${installerName}.sig\`）`,
        `  - Windows x64 便携版：\`${portableName}\``,
        `  - macOS Apple Silicon：\`${macDmgName}\` / 更新包 \`${macUpdaterName}\`（配 \`.sig\`）`,
        `  - Linux x64：\`${linuxAppImageName}\`（配 \`.sig\`）/ \`${linuxDebName}\``,
        `  - 校验与供应链：\`latest.json\`、\`SHA256SUMS.txt\`、\`${sbomName}\``,
      ]
    : [
        `- 前往 [GitHub Releases v${version}](https://github.com/Smith-106/niko-buddy/releases/tag/v${version}) 获取当前公开构建资产：`,
        `  - Windows x64 安装包：\`${installerName}\`（配签名 \`${installerName}.sig\`）`,
        `  - Windows x64 便携版：\`${portableName}\``,
        `  - 自动更新清单：\`latest.json\``,
        `  - 跨平台说明：历史 \`${CROSS_PLATFORM_REQUIRED_AFTER_TAG}\` 及此前标签仅附带 Windows 安装包；macOS Apple Silicon（\`.dmg\` / \`.app.tar.gz\`）、Linux x64（\`.AppImage\` / \`.deb\`）、\`SHA256SUMS.txt\` 与 CycloneDX SBOM 自后续发布标签（\`> ${CROSS_PLATFORM_REQUIRED_AFTER_TAG}\`）起正式随 Release 上线。`,
      ]

  return [
    DOWNLOAD_SYNC_START,
    `**v${version}**（${entry.date} 发布 —— **当前版本，GitHub Releases**）`,
    "",
    ...assetBullets,
    "",
    `### v${version} 更新要点`,
    "",
    ...highlights,
    DOWNLOAD_SYNC_END,
  ].join("\n")
}

export function renderDownloadAssetsSection(entry) {
  const version = entry.version
  const portableName = expectedPortableAssetName(version)
  const installerName = `niko-buddy_${version}_windows_X64.exe`
  const macDmgName = `niko-buddy_${version}_macOS_AppleSilicon.dmg`
  const linuxAppImageName = `niko-buddy_${version}_linux_X64.AppImage`
  const linuxDebName = `niko-buddy_${version}_linux_X64.deb`
  const crossPlatformPublished = hasPublishedCrossPlatformAssets(version)
  const portableNote = portableName.endsWith(".zip")
    ? "整目录便携压缩包，解压后运行 `niko-buddy.exe` 即可，内含 `pdfium.dll` 与 `skills/`，适合 U 盘随身携带或免安装场景。"
    : "便携免安装运行包，直接运行即可，适合 U 盘随身携带或免安装场景。"

  const crossPlatformLines = crossPlatformPublished
    ? [
        `- macOS Apple Silicon：[\`${macDmgName}\`](https://github.com/Smith-106/niko-buddy/releases/download/v${version}/${macDmgName})（配自动更新包 \`.app.tar.gz\` + \`.sig\`）`,
        `- Linux x64：[\`${linuxAppImageName}\`](https://github.com/Smith-106/niko-buddy/releases/download/v${version}/${linuxAppImageName})（配 \`.sig\`）或 [\`${linuxDebName}\`](https://github.com/Smith-106/niko-buddy/releases/download/v${version}/${linuxDebName})`,
      ]
    : [
        `- 历史 \`v${version}\` 标签在 GitHub Releases 仅包含 Windows x64 安装包与便携版（不提供无效 404 直链）。`,
        `- macOS Apple Silicon（\`.dmg\` / \`.app.tar.gz\`）与 Linux x64（\`.AppImage\` / \`.deb\`）已完成三端签名发布流水线接入，自后续发版标签（\`> ${CROSS_PLATFORM_REQUIRED_AFTER_TAG}\`）起在 [GitHub Releases](https://github.com/Smith-106/niko-buddy/releases) 同步上线；当前也可按源码文档自行构建。`,
      ]

  return [
    DOWNLOAD_ASSETS_START,
    "## Windows 安装包",
    "",
    `当前版本为 **v${version}**（${entry.date} 发布）。`,
    "",
    `下载 [\`${installerName}\`](https://github.com/Smith-106/niko-buddy/releases/download/v${version}/${installerName})，双击运行 NSIS 安装程序即可。`,
    "",
    "## 便携版",
    "",
    `下载 [\`${portableName}\`](https://github.com/Smith-106/niko-buddy/releases/download/v${version}/${portableName})（${portableNote}）`,
    "",
    "## macOS（Apple Silicon）与 Linux（x64）",
    "",
    ...crossPlatformLines,
    DOWNLOAD_ASSETS_END,
  ].join("\n")
}

export function applyDownloadDocSync(downloadText, entry) {
  const section = renderDownloadLatestSection(entry)
  const markerRe = new RegExp(`${DOWNLOAD_SYNC_START}[\\s\\S]*?${DOWNLOAD_SYNC_END}`)
  let next = downloadText
  if (markerRe.test(next)) {
    next = next.replace(markerRe, section)
  } else {
    const legacyLatestRe = /(## 最新版本\r?\n\r?\n)([\s\S]*?)(?=\r?\n> \*\*上一稳定版 v|\r?\n### v\d+\.\d+\.\d+)/
    if (!legacyLatestRe.test(next)) {
      throw new Error("docs-site/src/content/docs/download.md 中未找到 ## 最新版本 受控区块")
    }
    next = next.replace(legacyLatestRe, `$1${section}\n`)
  }

  const assetsSection = renderDownloadAssetsSection(entry)
  const assetsMarkerRe = new RegExp(`${DOWNLOAD_ASSETS_START}[\\s\\S]*?${DOWNLOAD_ASSETS_END}`)
  if (assetsMarkerRe.test(next)) {
    next = next.replace(assetsMarkerRe, assetsSection)
  } else {
    const legacyAssetsRe = /## Windows 安装包[\s\S]*?(?=\r?\n## 系统要求)/
    if (legacyAssetsRe.test(next)) {
      next = next.replace(legacyAssetsRe, `${assetsSection}\n`)
    }
  }
  return next
}

export function applyDocsSiteReadmeSync(readmeText, entry) {
  return readmeText.replace(
    /当前\s*`[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?`/,
    `当前 \`${entry.version}\``,
  )
}

export function applyClaudeMdSync(claudeText, entry) {
  return claudeText.replace(
    /(\*\*当前主干版本\*\*：`v)([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)(`)/,
    `$1${entry.version}$3`,
  )
}

export function applyContributingMdSync(contributingText, entry) {
  return contributingText.replace(
    /(发版版本号（当前 `v)([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)(`）)/,
    `$1${entry.version}$3`,
  )
}

export function applySecurityMdSync(securityText, entry) {
  const m = String(entry?.version ?? "").match(/^(\d+)\.(\d+)\.\d+/)
  if (!m) return securityText
  const minorSeries = `${m[1]}.${m[2]}`
  return securityText
    .replace(/(\|\s*`)\d+\.\d+\.x(`\s*\|\s*支持安全修复)/, `$1${minorSeries}.x$2`)
    .replace(/(\|\s*`<\s*)\d+\.\d+\.0(`\s*\|\s*不再维护)/, `$1${minorSeries}.0$2`)
}

export async function syncReleaseDocs({
  root = DEFAULT_ROOT,
  targetVersion,
  write = true,
} = {}) {
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
  const version = targetVersion ?? pkg.version
  const entries = await loadChangelogEntries(root)
  const entry = entries.find((e) => e?.version === version)
  if (!entry) {
    throw new Error(`src/lib/changelog.ts 中找不到版本 ${version} 的条目`)
  }

  const targets = [
    { rel: "README.md", transform: applyReadmeSync, optional: false },
    { rel: "docs-site/src/content/docs/download.md", transform: applyDownloadDocSync, optional: false },
    { rel: "docs-site/README.md", transform: applyDocsSiteReadmeSync, optional: true },
    { rel: "CLAUDE.md", transform: applyClaudeMdSync, optional: true },
    { rel: "CONTRIBUTING.md", transform: applyContributingMdSync, optional: true },
    { rel: "SECURITY.md", transform: applySecurityMdSync, optional: true },
  ]

  const changed = []
  for (const { rel, transform, optional } of targets) {
    const absPath = resolve(root, rel)
    if (optional && !existsSync(absPath)) continue
    const current = readFileSync(absPath, "utf8")
    const updated = transform(current, entry)
    if (updated !== current) {
      changed.push(rel)
      if (write) {
        writeFileSync(absPath, updated, "utf8")
      }
    }
  }

  return { ok: changed.length === 0 || write, version, changed }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const checkOnly = args.includes("--check")
  const versionArg = args.find((a) => /^\d+\.\d+\.\d+/.test(a))
  const res = await syncReleaseDocs({ targetVersion: versionArg, write: !checkOnly })
  if (checkOnly && res.changed.length > 0) {
    console.error(`[sync-release-docs] 发现文档版本未同步至 ${res.version}：${res.changed.join(", ")}`)
    process.exit(1)
  }
  console.log(
    res.changed.length === 0
      ? `[sync-release-docs] 文档已同步（v${res.version}，无需修改）`
      : `[sync-release-docs] 已同步 v${res.version} 至：${res.changed.join(", ")}`,
  )
}
