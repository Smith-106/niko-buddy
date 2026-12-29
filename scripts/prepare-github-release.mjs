import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { dirname, extname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { buildCurrentReleaseNotes } from "./release-notes.mjs"
import { assertSigningKeyExists } from "./signing-key.mjs"
import { packPortableZip } from "./build-portable.mjs"

const INSTALLER_EXTENSIONS = new Set([".exe", ".msi", ".zip"])

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * 严格按 `version` 精确匹配唯一安装包文件（禁止按 mtime 盲选旧版本残留产物）。
 */
export function selectVersionedInstaller(fileNames, version) {
  const escaped = escapeRegExp(version)
  const versionTokenRe = new RegExp(`(?:^|[_\\-.v])${escaped}(?:[_\\-.]|$)`, "i")
  const candidates = fileNames.filter((name) => {
    if (name.endsWith(".sig")) return false
    if (!INSTALLER_EXTENSIONS.has(extname(name).toLowerCase())) return false
    return versionTokenRe.test(name)
  })
  if (candidates.length === 0) {
    throw new Error(`未找到与版本 ${version} 匹配的 updater 安装包，请先执行 npm run build:github-release`)
  }
  if (candidates.length > 1) {
    throw new Error(
      `发现多个与版本 ${version} 匹配的 updater 安装包（必须唯一）：${candidates.join(", ")}`,
    )
  }
  return candidates[0]
}

/**
 * 构造 Tauri signer 子进程调用参数：严禁经 CLI 参数传递口令，
 * 统一通过子进程 `env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 传递。
 */
export function buildSignerSpawnSpec({ tauriCli, privateKeyPath, releaseAssetPath, env = process.env }) {
  return {
    args: [
      tauriCli,
      "signer",
      "sign",
      "--private-key-path",
      privateKeyPath,
      releaseAssetPath,
    ],
    env: {
      ...env,
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "",
    },
  }
}

export function generateSha256SumsFile(outDir, assetNames) {
  const lines = [...assetNames]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const digest = createHash("sha256").update(readFileSync(resolve(outDir, name))).digest("hex")
      return `${digest}  ${name}`
    })
  const content = `${lines.join("\n")}\n`
  writeFileSync(resolve(outDir, "SHA256SUMS.txt"), content, "utf8")
  return content
}

export async function runPrepareGithubRelease(root = resolve(dirname(fileURLToPath(import.meta.url)), "..")) {
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
  const releaseNotes = await buildCurrentReleaseNotes(root)
  const bundleDir = resolve(root, "src-tauri/target/release/bundle/nsis")
  const outDir = resolve(root, "release-github")
  const portableDir = resolve(root, "release-portable")
  const portableExe = resolve(portableDir, "niko-buddy.exe")

  if (!existsSync(bundleDir)) {
    throw new Error(`未找到安装包目录：${bundleDir}`)
  }

  const bundleFiles = readdirSync(bundleDir)
  const updaterAssetName = selectVersionedInstaller(bundleFiles, pkg.version)

  const updaterAssetPath = resolve(bundleDir, updaterAssetName)
  const releaseAssetName = `niko-buddy_${pkg.version}_windows_X64${extname(updaterAssetName)}`
  const releaseAssetPath = resolve(outDir, releaseAssetName)
  const releaseSignaturePath = `${releaseAssetPath}.sig`

  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  cpSync(updaterAssetPath, releaseAssetPath)

  const privateKeyPath = assertSigningKeyExists()
  const tauriCli = resolve(root, "node_modules/@tauri-apps/cli/tauri.js")
  const signerSpec = buildSignerSpawnSpec({
    tauriCli,
    privateKeyPath,
    releaseAssetPath,
    env: process.env,
  })
  const result = spawnSync(process.execPath, signerSpec.args, {
    stdio: "inherit",
    env: signerSpec.env,
  })
  if (result.status !== 0) {
    throw new Error("生成 updater 签名文件失败")
  }

  const hashedAssets = [releaseAssetName, `${releaseAssetName}.sig`, "latest.json"]
  if (existsSync(portableExe)) {
    const portableZipName = `niko-buddy_${pkg.version}_windows_X64_portable.zip`
    const portableZipOut = resolve(outDir, portableZipName)
    const packed = packPortableZip({
      root,
      outDir: portableDir,
      zipPath: portableZipOut,
      pkgVersion: pkg.version,
    })
    if (!packed.ok) {
      throw new Error(packed.error ?? "生成便携版整目录 ZIP 失败")
    }
    hashedAssets.push(portableZipName)
  }

  const signature = readFileSync(releaseSignaturePath, "utf8").trim()
  const latest = {
    version: pkg.version,
    notes: `Niko Buddy ${pkg.version} 发布版本`,
    pub_date: new Date().toISOString(),
    platforms: {
      "windows-x86_64": {
        signature,
        url: `https://github.com/Smith-106/niko-buddy/releases/download/v${pkg.version}/${releaseAssetName}`,
      },
    },
  }

  latest.notes = releaseNotes
  writeFileSync(resolve(outDir, "latest.json"), JSON.stringify(latest, null, 2), "utf8")
  writeFileSync(resolve(outDir, "release-notes.txt"), releaseNotes, "utf8")
  generateSha256SumsFile(outDir, hashedAssets)

  const verifyScript = resolve(root, "scripts/verify-windows-release-assets.mjs")
  const verifyResult = spawnSync(process.execPath, [verifyScript, outDir], {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      GITHUB_REF_NAME: process.env.GITHUB_REF_NAME || `v${pkg.version}`,
      GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY || "Smith-106/niko-buddy",
    },
  })
  if (verifyResult.status !== 0) {
    throw new Error("本地发布资产验签/完整性门禁失败（verify-windows-release-assets.mjs）")
  }

  console.log(`GitHub Release 产物已生成并验签通过：${outDir}`)
  console.log(`更新包：${releaseAssetName}`)
  console.log(`签名文件：${releaseAssetName}.sig`)
  console.log("校验清单：SHA256SUMS.txt")
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runPrepareGithubRelease()
}
