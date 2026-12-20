#!/usr/bin/env node
/**
 * check-release-cadence.mjs — 发布渠道与节奏机械检查（RELEASING「节奏审计」G5 的可执行化）
 *
 * 设计口径：
 *   - **门禁只判「被审版本」**（默认 Latest，可用 --tag 指定），不回头重判历史。
 *     历史违规以 INFO 汇总输出，供审计可见，不影响退出码。
 *   - 被审版本的节奏规则（stable = 非 prerelease 且非 draft；自 policy.semverTiersFrom 起启用 SemVer 分级）：
 *       默认/历史（< semverTiersFrom）：weekly-stable ≤ 1、same-day-duplicate = 0、thirty-day-stable ≤ 4
 *       Minor/Major（启用 minorCountExcludesPatch / minorWeeklyLimit / minorThirtyDayLimit）：
 *         剥离 patch 计数后 weekly-stable ≤ minorWeeklyLimit（默认 1）、same-day-duplicate = 0、
 *         thirty-day-stable ≤ minorThirtyDayLimit（默认 4），且同日总 stable ≤ 2（same-day-total-stable）
 *       Patch（启用 patchFastTrack）：
 *         same-day-patch ≤ 2、seventy-two-hour-patch ≤ 4、thirty-day-patch ≤ 8、same-day-total-stable ≤ 2
 *   - 资产：latest.json + 安装包 *.exe 必有同名 .sig；*_portable.zip（v2.37.0+，历史版本为 *_portable.exe）按设计无 sig。
 *   - 主干：被审版本 tag 必须是主干基准（默认探测 refs/remotes/smith/master → refs/remotes/origin/master，可用 --base-ref 覆盖）祖先（本地无 tag 或基准不可解析则 FAIL（fail-closed））。
 *   - 豁免：release-cadence-exemptions.json 登记且 scope 覆盖该规则的 tag 判通过，
 *     并打印豁免依据（RELEASING 要求用户明确批准 + 理由 + 范围）。
 *
 * 用法：node scripts/check-release-cadence.mjs [--repo <owner/name>] [--tag <tag>] [--base-ref <ref>] [--draft-promotion] [--json]
 * 退出码：0 = 通过（含豁免）；1 = 有违规；2 = 环境不可用（gh / git 失败）
 */
import { execFileSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const DEFAULT_REPO = "Smith-106/niko-buddy"
const EXEMPTIONS_PATH = join(ROOT, "release-cadence-exemptions.json")
const DAY_MS = 24 * 60 * 60 * 1000
const THIRTY_DAY_LIMIT = 4
const SAME_DAY_TOTAL_STABLE_LIMIT = 2
const PATCH_DAILY_LIMIT = 2
const PATCH_SEVENTY_TWO_HOUR_LIMIT = 4
const PATCH_THIRTY_DAY_LIMIT = 8

/**
 * 解析 SemVer 版本层级，用于分级发布节奏治理（避免 patch 热修复触发手动豁免膨胀）：
 * - prerelease: 含连字符预发布标签（如 v2.48.0-rc.1）
 * - major: X.0.0
 * - minor: X.Y.0 (Y > 0)
 * - patch: X.Y.Z (Z > 0)
 */
export function classifySemverRelease(tagName) {
  const m = String(tagName ?? "").match(/^v(\d+)\.(\d+)\.(\d+)(?:-([\w.]+))?$/)
  if (!m) return "unknown"
  if (m[4]) return "prerelease"
  const minor = Number(m[2])
  const patch = Number(m[3])
  if (patch > 0) return "patch"
  if (minor > 0) return "minor"
  return "major"
}

export function compareSemverTags(a, b) {
  const pa = String(a ?? "").match(/^v(\d+)\.(\d+)\.(\d+)/)
  const pb = String(b ?? "").match(/^v(\d+)\.(\d+)\.(\d+)/)
  if (!pa || !pb) return 0
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(pa[i]) - Number(pb[i])
    if (diff !== 0) return diff
  }
  return 0
}

/** 审计豁免登记表的历史体量、按规则分布与冻结上限（v2.48.0+ 禁止豁免膨胀）。 */
export function auditExemptions(exemptions = [], releases = [], policy = null) {
  const stables = stableReleases(releases)
  const byRule = {}
  const postFreezeTags = []
  const freezeFrom = typeof policy?.freezeExemptionsFrom === "string" ? policy.freezeExemptionsFrom : null
  for (const ex of exemptions) {
    const scopes = Array.isArray(ex?.scope) && ex.scope.length > 0 ? ex.scope : ["all"]
    for (const rule of scopes) {
      byRule[rule] = (byRule[rule] ?? 0) + 1
    }
    if (freezeFrom && typeof ex?.tag === "string" && compareSemverTags(ex.tag, freezeFrom) >= 0) {
      postFreezeTags.push(ex.tag)
    }
  }
  const uniqueTags = new Set(exemptions.map((e) => e?.tag).filter(Boolean))
  const violations = []
  if (
    typeof policy?.frozenHistoricalExemptionCount === "number" &&
    exemptions.length > policy.frozenHistoricalExemptionCount
  ) {
    violations.push(
      `豁免登记表超出历史冻结上限：当前 ${exemptions.length} 条 > 冻结上限 ${policy.frozenHistoricalExemptionCount} 条`,
    )
  }
  if (postFreezeTags.length > 0) {
    violations.push(
      `豁免登记表包含冻结线 ${freezeFrom} 及之后的标签：${postFreezeTags.join(", ")}`,
    )
  }
  return {
    totalEntries: exemptions.length,
    uniqueExemptedTags: uniqueTags.size,
    stableTotal: stables.length,
    exemptionRatio: stables.length > 0 ? Number((uniqueTags.size / stables.length).toFixed(4)) : 0,
    byRule,
    violations,
  }
}

/** UTC 时区下的 YYYY-MM-DD（消除本机时区漂移）。 */
export function localDay(iso) {
  const d = new Date(iso)
  const y = d.getUTCFullYear()
  const m = `${d.getUTCMonth() + 1}`.padStart(2, "0")
  const day = `${d.getUTCDate()}`.padStart(2, "0")
  return `${y}-${m}-${day}`
}

/** UTC 时区下 ISO 周键（周一为周首）：返回该周周一的 YYYY-MM-DD。 */
export function isoWeekKey(iso) {
  const d = new Date(iso)
  const utcMidnight = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  const dow = (utcMidnight.getUTCDay() + 6) % 7 // 周一=0
  utcMidnight.setUTCDate(utcMidnight.getUTCDate() - dow)
  return localDay(utcMidnight.toISOString())
}

/** releases → stable 列表（发布时间升序）。 */
export function stableReleases(releases) {
  return releases
    .filter((r) => r && !r.isPrerelease && !r.isDraft && r.publishedAt)
    .slice()
    .sort((a, b) => new Date(a.publishedAt) - new Date(b.publishedAt))
}

export function readExemptions(path = EXEMPTIONS_PATH) {
  if (!existsSync(path)) return { exemptions: [], policy: null }
  const parsed = JSON.parse(readFileSync(path, "utf8"))
  return {
    exemptions: Array.isArray(parsed.exemptions) ? parsed.exemptions : [],
    policy: parsed.policy && typeof parsed.policy === "object" ? parsed.policy : null,
  }
}

export function exemptionFor(exemptions, tag, rule) {
  return exemptions.find((e) => e && e.tag === tag && (!e.scope || e.scope.includes(rule)))
}

function shouldUsePatchFastTrack(targetTag, options = {}) {
  if (classifySemverRelease(targetTag) !== "patch") return false
  if (options.semverTiers === true) return true
  const policy = options.policy
  if (!policy || policy.patchFastTrack !== true) return false
  if (typeof policy.semverTiersFrom === "string" && compareSemverTags(targetTag, policy.semverTiersFrom) < 0) {
    return false
  }
  return true
}

function resolveMinorTierPolicy(targetTag, options = {}) {
  const tier = classifySemverRelease(targetTag)
  const policy = options.policy
  if (
    (tier !== "minor" && tier !== "major") ||
    !policy ||
    (typeof policy.semverTiersFrom === "string" && compareSemverTags(targetTag, policy.semverTiersFrom) < 0)
  ) {
    return {
      minorCountExcludesPatch: false,
      weeklyLimit: 1,
      thirtyDayLimit: THIRTY_DAY_LIMIT,
    }
  }
  return {
    minorCountExcludesPatch: policy.minorCountExcludesPatch === true,
    weeklyLimit:
      typeof policy.minorWeeklyLimit === "number" && policy.minorWeeklyLimit > 0
        ? policy.minorWeeklyLimit
        : 1,
    thirtyDayLimit:
      typeof policy.minorThirtyDayLimit === "number" && policy.minorThirtyDayLimit > 0
        ? policy.minorThirtyDayLimit
        : THIRTY_DAY_LIMIT,
  }
}

/**
 * 纯函数：只判定被审版本 targetTag 自身是否违反节奏。
 * 当启用 SemVer 分级策略（`options.semverTiers` 或 `options.policy` 且达到生效版本）时：
 * - major / minor 可通过 `minorCountExcludesPatch` / `minorWeeklyLimit` / `minorThirtyDayLimit` 与 patch 解耦，
 *   并始终强制同日 minor/major 零重复（`same-day-duplicate`）与同日总 stable 上限（`same-day-total-stable`）；
 * - patch 补丁修复免除 weekly/same-day 豁免膨胀，受独立 30 天 patch 窗口上限（默认 8）约束。
 * @returns {{tag: string, tier?: string, patchFastTrack?: boolean, rules: Array<{rule:string,detail:string,exempted?:boolean,reason?:string,approvedAt?:string}>}}
 */
export function evaluateTarget(releases, targetTag, exemptions = [], options = {}) {
  const stables = stableReleases(releases)
  const target = stables.find((r) => r.tagName === targetTag)
  if (!target) return { tag: targetTag, rules: [], missing: true }

  const at = new Date(target.publishedAt)
  const tier = classifySemverRelease(targetTag)
  const patchFastTrack = shouldUsePatchFastTrack(targetTag, options)
  const minorTier = resolveMinorTierPolicy(targetTag, options)
  const patchDailyLimit =
    typeof options.policy?.patchDailyLimit === "number" && options.policy.patchDailyLimit > 0
      ? options.policy.patchDailyLimit
      : PATCH_DAILY_LIMIT
  const patchSeventyTwoHourLimit =
    typeof options.policy?.patchSeventyTwoHourLimit === "number" && options.policy.patchSeventyTwoHourLimit > 0
      ? options.policy.patchSeventyTwoHourLimit
      : PATCH_SEVENTY_TWO_HOUR_LIMIT
  const patchThirtyDayLimit =
    typeof options.policy?.patchThirtyDayLimit === "number" && options.policy.patchThirtyDayLimit > 0
      ? options.policy.patchThirtyDayLimit
      : PATCH_THIRTY_DAY_LIMIT
  const sameDayTotalLimit =
    typeof options.policy?.sameDayTotalStableLimit === "number" && options.policy.sameDayTotalStableLimit > 0
      ? options.policy.sameDayTotalStableLimit
      : SAME_DAY_TOTAL_STABLE_LIMIT
  const rules = []
  const push = (rule, detail) => {
    const ex = exemptionFor(exemptions, targetTag, rule)
    rules.push(ex ? { rule, detail, exempted: true, reason: ex.reason, approvedAt: ex.approvedAt } : { rule, detail })
  }

  const cadencePool = minorTier.minorCountExcludesPatch
    ? stables.filter((r) => classifySemverRelease(r.tagName) !== "patch")
    : stables

  if (!patchFastTrack) {
    const week = isoWeekKey(target.publishedAt)
    const sameWeek = cadencePool.filter((r) => isoWeekKey(r.publishedAt) === week)
    if (sameWeek.length > minorTier.weeklyLimit) {
      const scopeLabel = minorTier.minorCountExcludesPatch ? "非 patch stable" : "stable"
      push(
        "weekly-stable",
        `ISO 周 ${week} 有 ${sameWeek.length} 个${scopeLabel}（上限 ${minorTier.weeklyLimit}）：${sameWeek.map((r) => r.tagName).join(", ")}`,
      )
    }

    const day = localDay(target.publishedAt)
    const sameDay = cadencePool.filter((r) => localDay(r.publishedAt) === day)
    if (sameDay.length > 1) {
      push("same-day-duplicate", `${day} 有 ${sameDay.length} 个 stable：${sameDay.map((r) => r.tagName).join(", ")}`)
    } else if (minorTier.minorCountExcludesPatch) {
      const sameDayTotal = stables.filter((r) => localDay(r.publishedAt) === day)
      if (sameDayTotal.length > sameDayTotalLimit) {
        push(
          "same-day-total-stable",
          `${day} 当日 stable 总计 ${sameDayTotal.length} 个（含 minor/major+patch，上限 ${sameDayTotalLimit}）：${sameDayTotal.map((r) => r.tagName).join(", ")}`,
        )
      }
    }
  }

  const windowStart = new Date(at.getTime() - 30 * DAY_MS)
  const inWindow = stables.filter((r) => {
    const t = new Date(r.publishedAt)
    return t >= windowStart && t <= at
  })
  if (patchFastTrack) {
    const day = localDay(target.publishedAt)
    const patchSameDay = stables.filter(
      (r) => localDay(r.publishedAt) === day && classifySemverRelease(r.tagName) === "patch",
    )
    const sameDayTotal = stables.filter((r) => localDay(r.publishedAt) === day)
    if (patchSameDay.length > patchDailyLimit) {
      push(
        "same-day-patch",
        `${day} 当日 patch stable ${patchSameDay.length} 个（上限 ${patchDailyLimit}）：${patchSameDay.map((r) => r.tagName).join(", ")}`,
      )
    } else if (sameDayTotal.length > sameDayTotalLimit) {
      push(
        "same-day-total-stable",
        `${day} 当日 stable 总计 ${sameDayTotal.length} 个（含 minor/major+patch，上限 ${sameDayTotalLimit}）：${sameDayTotal.map((r) => r.tagName).join(", ")}`,
      )
    }
    const window72hStart = new Date(at.getTime() - 3 * DAY_MS)
    const patchIn72h = stables.filter((r) => {
      if (classifySemverRelease(r.tagName) !== "patch") return false
      const t = new Date(r.publishedAt)
      return t >= window72hStart && t <= at
    })
    if (patchIn72h.length > patchSeventyTwoHourLimit) {
      push(
        "seventy-two-hour-patch",
        `发布前 72 小时 patch stable ${patchIn72h.length} 个（上限 ${patchSeventyTwoHourLimit}）：${patchIn72h.map((r) => r.tagName).join(", ")}`,
      )
    }
    const patchInWindow = inWindow.filter((r) => classifySemverRelease(r.tagName) === "patch")
    if (patchInWindow.length > patchThirtyDayLimit) {
      push(
        "thirty-day-patch",
        `发布前 30 天 patch stable ${patchInWindow.length} 个（上限 ${patchThirtyDayLimit}）：${patchInWindow.map((r) => r.tagName).join(", ")}`,
      )
    }
  } else {
    const windowPool = minorTier.minorCountExcludesPatch
      ? inWindow.filter((r) => classifySemverRelease(r.tagName) !== "patch")
      : inWindow
    if (windowPool.length > minorTier.thirtyDayLimit) {
      const scopeLabel = minorTier.minorCountExcludesPatch ? "非 patch stable" : "stable"
      push(
        "thirty-day-stable",
        `发布前 30 天${scopeLabel} ${windowPool.length} 个（上限 ${minorTier.thirtyDayLimit}）：${windowPool.map((r) => r.tagName).join(", ")}`,
      )
    }
  }

  return { tag: targetTag, tier, ...(patchFastTrack ? { patchFastTrack: true } : {}), rules }
}

/** 全体历史审计（INFO，不影响退出码）。 */
export function auditHistory(releases) {
  const stables = stableReleases(releases)
  const byWeek = new Map()
  const byDay = new Map()
  for (const r of stables) {
    const w = isoWeekKey(r.publishedAt)
    const d = localDay(r.publishedAt)
    byWeek.set(w, (byWeek.get(w) ?? 0) + 1)
    byDay.set(d, (byDay.get(d) ?? 0) + 1)
  }
  return {
    stableTotal: stables.length,
    weeks: [...byWeek.values()].filter((n) => n > 1).length,
    days: [...byDay.values()].filter((n) => n > 1).length,
    recent: stables.slice(-3).map((r) => `${r.tagName}@${localDay(r.publishedAt)}`),
  }
}

/**
 * 资产完整性：latest.json + 安装包 exe 同名 sig（portable 按设计无 sig）。
 * 审 Latest 时 prerelease 标记本身是问题（Latest 槽位不应指向内测版）；
 * 用 --tag 显式审某个 prerelease 时传 allowPrerelease，只查资产与 draft。
 */
/**
 * Portable asset format migration policy:
 * - v2.37.0+ must ship a full-directory zip (`niko-buddy_<ver>_windows_X64_portable.zip`).
 * - Historical releases <= v2.36.x shipped `niko-buddy_<ver>_windows_X64_portable.exe`.
 */
export function expectedPortableAssetName(version) {
  const match = String(version ?? "").match(/^(\d+)\.(\d+)\.(\d+)/)
  if (match) {
    const major = Number(match[1])
    const minor = Number(match[2])
    if (major > 2 || (major === 2 && minor >= 37)) {
      return `niko-buddy_${version}_windows_X64_portable.zip`
    }
  }
  return `niko-buddy_${version}_windows_X64_portable.exe`
}

export function evaluateLatestAssets(latest, assetNames, { allowPrerelease = false } = {}) {
  const problems = []
  if (!latest) return ["找不到被审 release"]
  if (latest.isPrerelease && !allowPrerelease) problems.push("被审 release 标记为 prerelease")
  if (latest.isDraft) problems.push("被审 release 是 draft")
  const names = assetNames ?? []
  if (!names.includes("latest.json")) problems.push("缺 latest.json")
  const installers = names.filter((n) => n.endsWith(".exe") && !n.includes("_portable"))
  if (installers.length === 0) problems.push("缺安装包 .exe 资产")
  for (const exe of installers) {
    if (!names.includes(`${exe}.sig`)) problems.push(`缺 ${exe}.sig`)
  }
  if (!latest.isDraft && typeof latest.tagName === "string") {
    const versionMatch = latest.tagName.match(/^v(\d+\.\d+\.\d+(?:-[\w.]+)?)$/)
    if (versionMatch) {
      const version = versionMatch[1]
      const expectedInstaller = `niko-buddy_${version}_windows_X64.exe`
      if (installers.length > 0 && !installers.includes(expectedInstaller)) {
        problems.push(`缺版本匹配安装包 ${expectedInstaller}`)
      }
      if (!latest.isPrerelease && !allowPrerelease) {
        const expectedPortable = expectedPortableAssetName(version)
        if (!names.includes(expectedPortable)) {
          problems.push(`缺便携版资产 ${expectedPortable}`)
        }
        if (requiresCrossPlatformAssets(latest.tagName)) {
          for (const reqAsset of requiredCrossPlatformAssetList(version)) {
            if (!names.includes(reqAsset)) {
              problems.push(`缺跨平台发布资产 ${reqAsset}`)
            }
          }
        }
      }
    }
  }
  return problems
}

function flattenApiPages(pages) {
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error("Invalid paginated GitHub response")
  return pages.flat()
}

function isUntaggedGitHubDraft(release) {
  return Boolean(
    release
      && release.draft === true
      && (release.tag_name === null || release.tag_name === undefined || release.tag_name === ""),
  )
}

export function readPublishedReleasePages(pages, latestTagName = null) {
  return flattenApiPages(pages).flatMap((release) => {
    if (isUntaggedGitHubDraft(release)) return []
    const validPublicationTime = typeof release?.published_at === "string" && Number.isFinite(Date.parse(release.published_at))
    if (!release
      || typeof release.tag_name !== "string" || !release.tag_name
      || typeof release.draft !== "boolean" || typeof release.prerelease !== "boolean"
      || (!validPublicationTime && !(release.draft && release.published_at === null))) {
      throw new Error("Invalid GitHub release metadata")
    }
    const isLatest = typeof latestTagName === "string" && latestTagName.length > 0
      && !release.draft && release.tag_name === latestTagName
    return [{
      tagName: release.tag_name,
      isDraft: release.draft,
      isPrerelease: release.prerelease,
      publishedAt: release.published_at,
      isLatest,
    }]
  })
}

function readLatestTagName(repo, run) {
  try {
    const latest = JSON.parse(run("gh", ["api", `repos/${repo}/releases/latest`]))
    if (!latest || typeof latest.tag_name !== "string" || !latest.tag_name) {
      throw new Error("Invalid GitHub latest release metadata")
    }
    return latest.tag_name
  } catch (err) {
    if (/\b404\b|Not Found/i.test(String(err?.message ?? ""))) return null
    throw err
  }
}

export function readDraftReleasePages(pages) {
  return flattenApiPages(pages).flatMap((release) => {
    if (isUntaggedGitHubDraft(release)) return []
    const validPublicationTime = typeof release?.published_at === "string" && Number.isFinite(Date.parse(release.published_at))
    if (!release || !Number.isSafeInteger(release.id) || release.id <= 0
      || typeof release.tag_name !== "string" || !release.tag_name
      || typeof release.draft !== "boolean" || typeof release.prerelease !== "boolean"
      || (!validPublicationTime && !(release.draft && release.published_at === null))) {
      throw new Error("Invalid GitHub release metadata")
    }
    return [{ id: release.id, tagName: release.tag_name, isDraft: release.draft, isPrerelease: release.prerelease, publishedAt: release.published_at, isLatest: false }]
  })
}

export function readDraftAssetPages(pages) {
  return flattenApiPages(pages).map((asset) => {
    if (!asset || typeof asset.name !== "string" || !asset.name || asset.state !== "uploaded"
      || !Number.isSafeInteger(asset.size) || asset.size <= 0
      || typeof asset.digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
      throw new Error("Incomplete GitHub draft asset metadata")
    }
    return asset.name
  })
}

export const CROSS_PLATFORM_REQUIRED_AFTER_TAG = "v2.48.2"

export function requiresCrossPlatformAssets(tagName) {
  return typeof tagName === "string" && /^v\d+\.\d+\.\d+$/.test(tagName) && compareSemverTags(tagName, CROSS_PLATFORM_REQUIRED_AFTER_TAG) > 0
}

export function requiredCrossPlatformAssetList(version) {
  return [
    "SHA256SUMS.txt",
    `niko-buddy_${version}_sbom.cdx.json`,
  ]
}

export function allowedCrossPlatformAssetNames(version) {
  return new Set(requiredCrossPlatformAssetList(version))
}

/** 模拟晋升未发布的 stable 草稿，不修改发行列表。 */
export function evaluateDraftPromotion(
  releases,
  targetTag,
  assetNames,
  publishedAt,
  exemptions = [],
  options = {},
) {
  const candidates = releases.filter((r) => r.tagName === targetTag)
  const target = candidates[0]
  if (candidates.length !== 1 || !target?.isDraft || target.isPrerelease || target.publishedAt || target.isLatest) {
    return { gate: { tag: targetTag, rules: [], missing: true }, assetProblems: ["Expected one unpublished stable release draft"] }
  }
  if (!/^v\d+\.\d+\.\d+$/.test(targetTag) || !Number.isFinite(Date.parse(publishedAt))) {
    return { gate: { tag: targetTag, rules: [], missing: true }, assetProblems: ["Invalid stable tag or promotion time"] }
  }
  const version = targetTag.slice(1)
  const exe = `niko-buddy_${version}_windows_X64.exe`
  const baseExpected = ["latest.json", exe, `${exe}.sig`, expectedPortableAssetName(version)]
  const crossAssets = requiredCrossPlatformAssetList(version)
  const requireCrossPlatform = requiresCrossPlatformAssets(targetTag)
  const expected = requireCrossPlatform ? [...baseExpected, ...crossAssets] : baseExpected
  const allowedAll = new Set([...baseExpected, ...crossAssets])
  const names = assetNames ?? []
  const assetProblems = expected.filter((name) => !names.includes(name)).map((name) => `Missing ${name}`)
  const hasDuplicates = new Set(names).size !== names.length
  const hasUnexpected = names.some((name) => !allowedAll.has(name))
  if ((hasDuplicates || hasUnexpected) && assetProblems.length === 0) {
    assetProblems.push("Unexpected draft asset set")
  }
  const projected = releases.map((r) => (r === target ? { ...r, isDraft: false, publishedAt } : r))
  return { gate: evaluateTarget(projected, targetTag, exemptions, options), assetProblems }
}

/** 被审 tag 不占 Latest 槽位时，prerelease 标记不算资产问题。 */
export function allowsPrerelease(releases, targetTag) {
  return releases.find((r) => r.isLatest)?.tagName !== targetTag
}

function sh(cmd, args) {
  return execFileSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))
function defaultSleep(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
}

const SINGLE_RELEASE_BACKOFF_MS = [2000, 4000, 8000]

function normalizeSingleReleasePublishedAt(raw) {
  const val = raw?.publishedAt
  if (val === null || val === undefined || val === "" || val === "0001-01-01T00:00:00Z") {
    return null
  }
  return val
}

/**
 * 分页 `/releases?per_page=100` 漏页兜底：通过 `gh release view <tag>` 按精确 tag 单条回查并重试 3 次。
 */
export function lookupSingleReleaseByTag(
  repo,
  targetTag,
  { draftPromotion = false, latestTagName = null, run = sh, sleep = defaultSleep } = {},
) {
  for (const waitMs of SINGLE_RELEASE_BACKOFF_MS) {
    sleep(waitMs)
    try {
      const raw = JSON.parse(
        run("gh", [
          "release",
          "view",
          targetTag,
          "--repo",
          repo,
          "--json",
          "databaseId,tagName,isDraft,isPrerelease,publishedAt,createdAt",
        ]),
      )
      if (
        !raw ||
        typeof raw !== "object" ||
        !Number.isSafeInteger(raw.databaseId) ||
        raw.databaseId <= 0 ||
        raw.tagName !== targetTag ||
        typeof raw.isDraft !== "boolean" ||
        typeof raw.isPrerelease !== "boolean"
      ) {
        continue
      }
      const publishedAt = normalizeSingleReleasePublishedAt(raw)
      const validPublicationTime =
        typeof publishedAt === "string" && Number.isFinite(Date.parse(publishedAt))
      if (!validPublicationTime && !(raw.isDraft && publishedAt === null)) {
        continue
      }
      return {
        id: raw.databaseId,
        tagName: raw.tagName,
        isDraft: raw.isDraft,
        isPrerelease: raw.isPrerelease,
        publishedAt,
        isLatest:
          !draftPromotion &&
          !raw.isDraft &&
          typeof latestTagName === "string" &&
          latestTagName.length > 0 &&
          raw.tagName === latestTagName,
      }
    } catch {
      // GitHub Release 刚创建或副本同步延迟时的瞬态失败，按退避序列重试
    }
  }
  return null
}

/** 解析主干对比基准 ref：显式参数优先，否则依次探测 smith/master → origin/master，兜底 smith/master。 */
export function resolveBaseRef(explicitBaseRef, draftPromotion = false, run = sh) {
  if (explicitBaseRef) return explicitBaseRef
  void draftPromotion
  const candidates = ["refs/remotes/smith/master", "refs/remotes/origin/master"]
  for (const ref of candidates) {
    try {
      run("git", ["rev-parse", "--verify", ref])
      return ref
    } catch {
      // 当前远端主干 ref 不存在，继续探测下一个候选
    }
  }
  return "refs/remotes/smith/master"
}

function parseArgs(argv) {
  const pick = (flag) => {
    const i = argv.indexOf(flag)
    if (i < 0) return null
    const value = argv[i + 1]
    if (!value || value.startsWith("-")) throw new Error(`${flag} requires a value`)
    return value
  }
  return {
    repo: pick("--repo") ?? DEFAULT_REPO,
    tag: pick("--tag"),
    simulateTag: pick("--simulate-tag"),
    baseRef: pick("--base-ref"),
    json: argv.includes("--json"),
    draftPromotion: argv.includes("--draft-promotion"),
  }
}

export function main(argv = process.argv.slice(2), run = sh, options = {}) {
  const sleep = typeof options?.sleep === "function" ? options.sleep : defaultSleep
  const wantsJson = argv.includes("--json")
  const emitEarlyError = (exitCode, error, extra = {}) => {
    if (wantsJson) {
      console.log(JSON.stringify({ ok: false, exitCode, error, ...extra }, null, 2))
    } else {
      console.error(error)
    }
    return exitCode
  }

  let args
  try {
    args = parseArgs(argv)
  } catch (err) {
    return emitEarlyError(2, err instanceof Error ? err.message : String(err))
  }
  const { repo, tag, simulateTag, baseRef, json, draftPromotion } = args
  if (simulateTag && (tag || draftPromotion)) {
    return emitEarlyError(2, "--simulate-tag cannot be combined with --tag or --draft-promotion", {
      repo,
      simulateTag,
    })
  }
  if (simulateTag && !/^v\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(simulateTag)) {
    return emitEarlyError(2, `--simulate-tag requires a valid SemVer tag vX.Y.Z[-pre] (got: ${simulateTag})`, {
      repo,
      simulateTag,
    })
  }
  if (draftPromotion && (!tag || !/^v\d+\.\d+\.\d+$/.test(tag) || repo !== DEFAULT_REPO)) {
    return emitEarlyError(2, "--draft-promotion requires a stable --tag vX.Y.Z for Smith-106/niko-buddy", {
      repo,
      tag: tag ?? null,
      draftPromotion,
    })
  }
  let releases
  let latestTagName = null
  try {
    const pages = JSON.parse(run("gh", ["api", "--paginate", "--slurp", `repos/${repo}/releases?per_page=100`]))
    if (draftPromotion) {
      releases = readDraftReleasePages(pages)
    } else {
      const parsed = readPublishedReleasePages(pages)
      latestTagName = readLatestTagName(repo, run)
      releases = latestTagName
        ? parsed.map((r) => ({ ...r, isLatest: !r.isDraft && r.tagName === latestTagName }))
        : parsed
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return emitEarlyError(2, `[cadence] 无法读取 release 列表（${repo}）：${msg}`, {
      repo,
      tag: simulateTag ?? tag ?? null,
      draftPromotion,
    })
  }

  const targetTag = simulateTag ?? tag ?? releases.find((r) => r.isLatest)?.tagName
  if (!targetTag) {
    return emitEarlyError(2, "[cadence] 找不到被审 release（无 Latest 且未指定 --tag）", {
      repo,
      tag: null,
      draftPromotion,
    })
  }
  let target = releases.find((r) => r.tagName === targetTag) ?? null
  if (simulateTag) {
    if (target) {
      return emitEarlyError(1, `[cadence] Simulated tag already exists as a release: ${simulateTag}`, {
        repo,
        tag: simulateTag,
        simulateTag: true,
      })
    }
    const simulatedNow = typeof options?.now === "string" ? options.now : new Date().toISOString()
    const isPre = classifySemverRelease(simulateTag) === "prerelease"
    target = {
      tagName: simulateTag,
      isDraft: false,
      isPrerelease: isPre,
      publishedAt: simulatedNow,
      isLatest: false,
    }
    releases = [...releases, target]
  } else if (!target && tag) {
    const fallback = lookupSingleReleaseByTag(repo, tag, {
      draftPromotion,
      latestTagName,
      run,
      sleep,
    })
    if (fallback) {
      releases = [...releases, fallback]
      target = fallback
    }
  }
  if (!target && !draftPromotion) {
    return emitEarlyError(1, `[cadence] Release not found: ${targetTag}`, {
      repo,
      tag: targetTag,
      draftPromotion,
    })
  }
  const { exemptions, policy } = readExemptions()
  const exemptionAudit = auditExemptions(exemptions, releases, policy)
  let gate = evaluateTarget(releases, targetTag, exemptions, { policy })
  const history = auditHistory(releases)

  let assetProblems = []
  if (simulateTag) {
    // 预发布模拟模式：release 尚未创建，跳过远端资产检查，仅校验节奏、豁免冻结与主干祖先关系。
  } else if (draftPromotion) {
    const promotionTime = new Date().toISOString()
    // No asset lookup by draft tag; bind the asset read to the unpublished release ID.
    const candidate = evaluateDraftPromotion(releases, targetTag, [], promotionTime, exemptions, { policy })
    gate = candidate.gate
    if (gate.missing) {
      assetProblems = candidate.assetProblems
    } else {
      try {
        const names = readDraftAssetPages(JSON.parse(run("gh", ["api", "--paginate", "--slurp", `repos/${repo}/releases/${target.id}/assets?per_page=100`])))
        ;({ gate, assetProblems } = evaluateDraftPromotion(releases, targetTag, names, promotionTime, exemptions, { policy }))
      } catch (err) {
        assetProblems = [`资产读取失败：${err.message}`]
      }
    }
  } else if (target) {
    try {
      const names = JSON.parse(run("gh", ["release", "view", targetTag, "--repo", repo, "--json", "assets"])).assets.map((a) => a.name)
      assetProblems = evaluateLatestAssets(target, names, { allowPrerelease: allowsPrerelease(releases, targetTag) })
    } catch (err) {
      assetProblems = [`资产读取失败：${err.message}`]
    }
  }

  const trunkWarnings = []
  let trunkFailed = null
  const revRef = `refs/tags/${targetTag}^{commit}`
  try {
    run("git", ["rev-parse", "--verify", revRef])
    const trunkRef = resolveBaseRef(baseRef, draftPromotion, run)
    try {
      run("git", ["merge-base", "--is-ancestor", revRef, trunkRef])
    } catch {
      trunkFailed = `${targetTag} 不是 ${trunkRef} 的祖先（悬在旁支）`
    }
  } catch {
    trunkFailed = `${targetTag}: 本地无此 tag，主干校验失败`
  }

  if (!trunkFailed && !simulateTag && (draftPromotion ? !gate.missing : Boolean(target))) {
    const ref = `refs/tags/${targetTag}`
    try {
      const localTag = run("git", ["rev-parse", "--verify", ref])
      const remote = JSON.parse(run("gh", ["api", `repos/${repo}/git/ref/tags/${targetTag}`]))
      if (!/^[a-f0-9]{40}$/.test(localTag) || remote?.ref !== ref || remote?.object?.sha !== localTag) {
        trunkFailed = `${targetTag}: remote tag does not match the local tag object`
      }
    } catch (err) {
      trunkFailed = `${targetTag}: remote tag could not be verified: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  const real = gate.rules.filter((r) => !r.exempted)
  const exempted = gate.rules.filter((r) => r.exempted)
  const failed = real.length + assetProblems.length + (trunkFailed ? 1 : 0) + exemptionAudit.violations.length

  if (json) {
    console.log(JSON.stringify({
      ok: failed === 0,
      exitCode: failed === 0 ? 0 : 1,
      repo,
      tag: targetTag,
      draftPromotion,
      simulated: Boolean(simulateTag),
      gate,
      history,
      exemptionAudit,
      assetProblems,
      trunkWarnings,
      trunkFailed,
    }, null, 2))
  } else {
    console.log(`[cadence] 被审版本：${targetTag}${target?.isDraft ? "（未发布草稿）" : target ? `（${localDay(target.publishedAt)} 发布）` : "（不存在）"}`)
    console.log(
      `[cadence] INFO 历史：stable 共 ${history.stableTotal} 个，多 stable 周 ${history.weeks} 个、多 stable 日 ${history.days} 个（历史不参与门禁）`,
    )
    console.log(`[cadence] INFO 最近 stable：${history.recent.join(", ") || "无"}`)
    for (const r of exempted) console.log(`[cadence] EXEMPT ${r.rule} ${targetTag} -- ${r.reason ?? "已登记豁免"}（批准于 ${r.approvedAt ?? "?"}）`)
    for (const w of trunkWarnings) console.log(`[cadence] WARN ${w}`)
    for (const v of exemptionAudit.violations) console.log(`[cadence] FAIL exemption-freeze -- ${v}`)
    for (const p of assetProblems) console.log(`[cadence] FAIL latest-assets ${targetTag} -- ${p}`)
    if (trunkFailed) console.log(`[cadence] FAIL trunk ${targetTag} -- ${trunkFailed}`)
    for (const r of real) console.log(`[cadence] FAIL ${r.rule} ${targetTag} -- ${r.detail}`)
    if (gate.missing && !draftPromotion) console.log(`[cadence] WARN ${targetTag} 不在 stable 列表中（prerelease 渠道不受节奏门约束）`)
    console.log(
      failed === 0
        ? `[cadence] RESULT: PASS（${targetTag}，豁免 ${exempted.length} 项）`
        : `[cadence] RESULT: FAIL（${targetTag}，${failed} 项违规，其中 ${real.length} 项未豁免）`,
    )
  }
  return failed === 0 ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}
