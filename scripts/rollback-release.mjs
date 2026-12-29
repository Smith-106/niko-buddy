#!/usr/bin/env node
/**
 * rollback-release.mjs — 发布后紧急回滚自动化脚本 (D9.4)
 *
 * 在不破坏已公开 git tag（遵循 RELEASING.md 禁止移动/删除公开 tag 纪律）的前提下，
 * 将 GitHub Releases 的 `Latest` 指针原子重钉至已验证的健康版本（同步使 Tauri
 * `/releases/latest/download/latest.json` 端点立即回退至目标版本），并可选将故障版本
 * 标记为 prerelease（避免自动更新器再次拉取故障包）。
 *
 * 边界声明（#200.12）：因 Tauri updater 默认未开启 `allowDowngrades`（仅接受 remote > current），
 * 重钉 Latest 仅止血尚未升级到故障版的客户端；已升级至故障版的用户不会自动降级，须通过标准
 * fix-forward 发布更高版本号修复版（或手动下载旧版安装包覆盖）。
 *
 * 默认 dry-run（只读校验 + 打印将执行的 `gh` 命令）；必须显式传入 `--execute` 才执行变更。
 *
 * Usage:
 *   node scripts/rollback-release.mjs --target-tag v2.48.2 [--broken-tag v2.48.3] [--repo Smith-106/niko-buddy] [--execute]
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

const TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

export function parseRollbackArgs(argv) {
  let targetTag = ""
  let brokenTag = ""
  let repo = process.env.GITHUB_REPOSITORY || "Smith-106/niko-buddy"
  let execute = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--target-tag" && argv[i + 1]) {
      targetTag = argv[++i].trim()
    } else if (arg === "--broken-tag" && argv[i + 1]) {
      brokenTag = argv[++i].trim()
    } else if (arg === "--repo" && argv[i + 1]) {
      repo = argv[++i].trim()
    } else if (arg === "--execute") {
      execute = true
    } else if (arg === "--dry-run") {
      execute = false
    }
  }
  return { targetTag, brokenTag, repo, execute }
}

/**
 * 校验回滚目标版本与可选故障版本的发布元数据（fail-closed）。
 */
export function validateRollbackPlan({ targetTag, brokenTag, repo, targetRelease, brokenRelease }) {
  assert.ok(TAG_RE.test(targetTag), `Invalid target tag format: ${targetTag || "(empty)"}`)
  assert.ok(REPO_RE.test(repo), `Invalid repository format: ${repo || "(empty)"}`)
  if (brokenTag) {
    assert.ok(TAG_RE.test(brokenTag), `Invalid broken tag format: ${brokenTag}`)
    assert.notEqual(brokenTag, targetTag, "brokenTag and targetTag must differ")
  }
  assert.ok(targetRelease && typeof targetRelease === "object", `Target release ${targetTag} not found`)
  assert.equal(targetRelease.tagName, targetTag, `Target release tag mismatch: ${targetRelease.tagName}`)
  assert.equal(targetRelease.isDraft, false, `Target release ${targetTag} is still a draft; cannot pin as Latest`)
  assert.equal(
    targetRelease.isPrerelease,
    false,
    `Target release ${targetTag} is a prerelease; rollback target must be a stable release`,
  )
  const assetNames = new Set((targetRelease.assets ?? []).map((a) => a?.name).filter(Boolean))
  assert.ok(assetNames.has("latest.json"), `Target release ${targetTag} is missing latest.json updater manifest`)
  const ver = targetTag.slice(1)
  const winInstaller = `niko-buddy_${ver}_windows_X64.exe`
  assert.ok(assetNames.has(winInstaller), `Target release ${targetTag} is missing ${winInstaller}`)
  assert.ok(assetNames.has(`${winInstaller}.sig`), `Target release ${targetTag} is missing ${winInstaller}.sig`)

  if (brokenTag) {
    assert.ok(brokenRelease && typeof brokenRelease === "object", `Broken release ${brokenTag} not found`)
    assert.equal(brokenRelease.tagName, brokenTag, `Broken release tag mismatch: ${brokenRelease.tagName}`)
    assert.equal(brokenRelease.isDraft, false, `Broken release ${brokenTag} is already an unpublished draft`)
  }
  return {
    ok: true,
    repo,
    targetTag,
    brokenTag: brokenTag || null,
    targetAssetsCount: assetNames.size,
  }
}

export function buildRollbackCommands({ targetTag, brokenTag, repo }) {
  const cmds = []
  if (brokenTag) {
    cmds.push(["release", "edit", brokenTag, "--repo", repo, "--prerelease", "--latest=false"])
  }
  cmds.push(["release", "edit", targetTag, "--repo", repo, "--latest"])
  return cmds
}

function fetchReleaseMetadata(tag, repo, exec = execFileSync) {
  const raw = exec(
    "gh",
    ["release", "view", tag, "--repo", repo, "--json", "tagName,isDraft,isPrerelease,assets"],
    { encoding: "utf8" },
  )
  return JSON.parse(raw)
}

const ROLLBACK_SCOPE_NOTICE =
  "Repinning GitHub Latest stops un-upgraded clients from pulling the broken release; already-upgraded clients will NOT auto-downgrade (allowDowngrades is disabled) and require a higher-version fix-forward release."

export function runRollback(argv = process.argv.slice(2), deps = {}) {
  const exec = deps.exec ?? execFileSync
  const log = deps.log ?? console.log
  const parsed = parseRollbackArgs(argv)
  const targetRelease = fetchReleaseMetadata(parsed.targetTag, parsed.repo, exec)
  const brokenRelease = parsed.brokenTag ? fetchReleaseMetadata(parsed.brokenTag, parsed.repo, exec) : null
  const summary = validateRollbackPlan({ ...parsed, targetRelease, brokenRelease })
  const commands = buildRollbackCommands(parsed)

  if (!parsed.execute) {
    log(
      JSON.stringify(
        {
          mode: "dry-run",
          ...summary,
          notice: ROLLBACK_SCOPE_NOTICE,
          commands: commands.map((args) => `gh ${args.join(" ")}`),
        },
        null,
        2,
      ),
    )
    return 0
  }

  for (const args of commands) {
    exec("gh", args, { stdio: "inherit" })
  }
  log(
    JSON.stringify(
      {
        mode: "executed",
        ...summary,
        notice: ROLLBACK_SCOPE_NOTICE,
        commandsExecuted: commands.map((args) => `gh ${args.join(" ")}`),
      },
      null,
      2,
    ),
  )
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exit(runRollback())
  } catch (err) {
    console.error(`[rollback-release] FAIL: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
