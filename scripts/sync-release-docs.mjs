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
 * 历史 <= v2.48.2 公开标签仅含 Windows 四件套；`SHA256SUMS.txt` 与 CycloneDX SBOM
 * 随 > v2.48.2 发布标签上线（Windows x64 单平台发布，与 check-release-cadence.mjs 口径一致，避免 404 死链）。
 */
export function hasPublishedCrossPlatformAssets(version) {
  return compareSemverTags(`v${version}`, CROSS_PLATFORM_REQUIRED_AFTER_TAG) > 0
}

export function renderReadmeCurrentSection(entry) {
  const version = entry.version
  const portableName = expectedPortableAssetName(version)
  const installerName = `niko-buddy_${version}_windows_X64.exe`
  const bullets = (entry.highlights?.zh ?? []).slice(0, 6).map((item) => `- ${item}`)
  const supplyChainPublished = hasPublishedCrossPlatformAssets(version)
  const assetSummary = supplyChainPublished
    ? `Windows x64 \`${installerName}\` / 便携版 \`${portableName}\`，配 \`latest.json\`、\`SHA256SUMS.txt\` 与 CycloneDX SBOM`
    : `Windows x64 \`${installerName}\` / 便携版 \`${portableName}\`（配 \`latest.json\`）`

  return [
    README_SYNC_START,
    `## v${version}（${entry.date} 同步，当前主干版本）`,
    "",
    `**当前主干版本（${entry.date} 同步）**：版本号以 \`package.json\` / \`src-tauri/tauri.conf.json\` / \`src-tauri/Cargo.toml\` 为唯一真源；实际可下载安装包请前往 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 或 [最新已签发版本](https://github.com/Smith-106/niko-buddy/releases/latest) 获取（若 \`v${version}\` tag Release 尚待签发，请直接下载列表中的最新已发布版本，避免访问未创建标签造成 404）。官方仅交付 Windows x64 资产（${assetSummary}）；当前阶段接受未附带商业 Windows Authenticode 签名的开源发行（首次安装可能触发 SmartScreen 提示），应用内自动更新与供应链完整性固定由 Tauri Updater Ed25519 签名（\`.sig\`）、\`SHA256SUMS.txt\`、CycloneDX SBOM 与 SLSA 溯源证明保障。`,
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
  const sbomName = `niko-buddy_${version}_sbom.cdx.json`
  const highlights = (entry.highlights?.zh ?? []).slice(0, 6).map((item) => `- ${item}`)
  const supplyChainPublished = hasPublishedCrossPlatformAssets(version)

  const assetBullets = supplyChainPublished
    ? [
        `- 前往 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 或 [最新已签发版本](https://github.com/Smith-106/niko-buddy/releases/latest) 获取实际已发布构建资产（Windows x64；若 \`v${version}\` 对应 tag Release 尚未在 GitHub 创建，请直接下载最新已签发版本，以免遇到 404）：`,
        `  - Windows x64 安装包：\`${installerName}\`（配 Tauri Updater Ed25519 签名 \`${installerName}.sig\`）`,
        `  - Windows x64 便携版：\`${portableName}\``,
        `  - 校验与供应链：\`latest.json\`、\`SHA256SUMS.txt\`、\`${sbomName}\``,
        `  - Authenticode 签名说明：官方当前采用开源未签名 Windows x64 发行模式（暂不附带商业 Windows Authenticode 证书，首次安装可能弹出 SmartScreen 提示）；应用内自动更新固定由 Ed25519 \`.sig\` 校验，请结合 \`SHA256SUMS.txt\` 与 SLSA 溯源核对完整性`,
      ]
    : [
        `- 前往 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 或 [最新已签发版本](https://github.com/Smith-106/niko-buddy/releases/latest) 获取当前公开构建资产（Windows x64）：`,
        `  - Windows x64 安装包：\`${installerName}\`（配 Tauri Updater Ed25519 签名 \`${installerName}.sig\`）`,
        `  - Windows x64 便携版：\`${portableName}\``,
        `  - 自动更新清单：\`latest.json\``,
      ]

  return [
    DOWNLOAD_SYNC_START,
    `**v${version}**（${entry.date} 同步 —— **当前主干版本；以 GitHub Releases 实际已签发版本为准**）`,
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
  const portableNote = portableName.endsWith(".zip")
    ? "整目录便携压缩包，解压后运行 `niko-buddy.exe` 即可，内含 `pdfium.dll` 与 `skills/`，适合 U 盘随身携带或免安装场景。"
    : "便携免安装运行包，直接运行即可，适合 U 盘随身携带或免安装场景。"

  return [
    DOWNLOAD_ASSETS_START,
    "## Windows 安装包",
    "",
    `当前主干版本为 **v${version}**（${entry.date} 同步）。请前往 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 或 [最新已签发版本](https://github.com/Smith-106/niko-buddy/releases/latest) 下载对应安装包（若 \`v${version}\` tag Release 尚未签发，请先选用最新已发布版本，避免直接访问未创建标签的 404 链接）。`,
    "",
    `预期资产文件名：\`${installerName}\`，下载后双击运行 NSIS 安装程序即可。当前阶段官方安装包以开源未签名（无商业 Windows Authenticode 证书）模式发行，首次运行 Windows SmartScreen 可能弹出“未知发布者”提示，请先核对发布页 \`SHA256SUMS.txt\` 与 SLSA 构建溯源后再点击“更多信息 → 仍要运行”。`,
    "",
    "## 便携版",
    "",
    `预期资产文件名：\`${portableName}\`（${portableNote}），同样请通过 [GitHub Releases 列表](https://github.com/Smith-106/niko-buddy/releases) 下载最新已签发版本对应资产。`,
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
