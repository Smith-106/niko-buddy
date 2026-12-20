import { describe, expect, it, vi } from "vitest"
import {
  allowsPrerelease,
  auditExemptions,
  auditHistory,
  classifySemverRelease,
  evaluateDraftPromotion,
  evaluateLatestAssets,
  evaluateTarget,
  expectedPortableAssetName,
  isoWeekKey,
  localDay,
  lookupSingleReleaseByTag,
  main,
  readDraftReleasePages,
  readDraftAssetPages,
  readPublishedReleasePages,
  resolveBaseRef,
  stableReleases,
} from "./check-release-cadence.mjs"

const rel = (tagName, publishedAt, extra = {}) => ({
  tagName,
  publishedAt,
  isDraft: false,
  isPrerelease: false,
  isLatest: false,
  ...extra,
})

describe("release cadence gate", () => {
  it("groups by UTC day and ISO week starting Monday (timezone-independent)", () => {
    // 2026-10-18 是 UTC 周日；10-17 是 UTC 周六 → 同一 ISO 周（2026-10-12）
    expect(localDay("2026-10-18T00:13:27Z")).toBe("2026-10-18")
    expect(localDay("2026-10-17T23:59:59Z")).toBe("2026-10-17")
    expect(isoWeekKey("2026-10-18T02:13:27Z")).toBe("2026-10-12")
    expect(isoWeekKey("2026-10-17T14:17:36Z")).toBe("2026-10-12")
    // 2026-10-19 是下周一 → 新周 2026-10-19
    expect(isoWeekKey("2026-10-19T00:00:00Z")).toBe("2026-10-19")
  })

  it("ignores prerelease and draft releases in the stable series", () => {
    const stables = stableReleases([
      rel("v1.0.0", "2026-10-01T00:00:00Z"),
      rel("v1.0.1", "2026-10-02T00:00:00Z", { isPrerelease: true }),
      rel("v1.0.2", "2026-10-03T00:00:00Z", { isDraft: true }),
    ])
    expect(stables.map((r) => r.tagName)).toEqual(["v1.0.0"])
  })

  it("flags a second stable in the same ISO week", () => {
    const releases = [rel("v1.0.0", "2026-10-17T14:17:36Z"), rel("v1.0.1", "2026-10-18T02:13:27Z")]
    const gate = evaluateTarget(releases, "v1.0.1", [])
    expect(gate.rules.map((r) => r.rule)).toEqual(["weekly-stable"])
    expect(gate.rules[0].exempted).toBeUndefined()
  })

  it("flags two stables on the same local day", () => {
    const releases = [rel("v1.0.0", "2026-10-18T00:10:00Z"), rel("v1.0.1", "2026-10-18T02:13:27Z")]
    const rules = evaluateTarget(releases, "v1.0.1", []).rules.map((r) => r.rule)
    expect(rules).toContain("same-day-duplicate")
  })

  it("flags more than four stable releases in the trailing 30 days", () => {
    const releases = [1, 2, 3, 4, 5].map((n) => rel(`v2.0.${n}`, `2026-09-${10 + n}T00:00:00Z`))
    const rules = evaluateTarget(releases, "v2.0.5", []).rules.map((r) => r.rule)
    expect(rules).toContain("thirty-day-stable")
  })

  it("exemptions cover only the declared rules and keep the basis visible", () => {
    const releases = [rel("v2.17.0", "2026-10-17T14:17:36Z"), rel("v2.17.1", "2026-10-18T02:13:27Z")]
    const exemptions = [
      { tag: "v2.17.1", reason: "fix-forward", approvedAt: "2026-10-18", scope: ["weekly-stable"] },
    ]
    const gate = evaluateTarget(releases, "v2.17.1", exemptions)
    const weekly = gate.rules.find((r) => r.rule === "weekly-stable")
    expect(weekly.exempted).toBe(true)
    expect(weekly.reason).toBe("fix-forward")
    // 未列入 scope 的同日重复仍会报（本用例同周但不同日，只有 weekly 一条）
    expect(gate.rules.filter((r) => !r.exempted)).toEqual([])
  })

  it("does not resurrect historical violations when gating a clean target", () => {
    const releases = [
      rel("v1.0.0", "2026-08-01T00:00:00Z"),
      rel("v1.0.1", "2026-08-01T06:00:00Z"), // 历史同日重复
      rel("v1.1.0", "2026-09-20T00:00:00Z"),
      rel("v1.1.1", "2026-10-16T00:00:00Z"),
    ]
    const gate = evaluateTarget(releases, "v1.1.1", [])
    expect(gate.rules).toEqual([])
    const history = auditHistory(releases)
    expect(history.stableTotal).toBe(4)
    expect(history.days).toBe(1)
  })

  it("requires latest.json plus a signed installer and tolerates portable without sig", () => {
    const latest = rel("v2.17.1", "2026-10-18T02:13:27Z", { isLatest: true })
    const ok = evaluateLatestAssets(latest, [
      "latest.json",
      "niko-buddy_2.17.1_windows_X64.exe",
      "niko-buddy_2.17.1_windows_X64.exe.sig",
      "niko-buddy_2.17.1_windows_X64_portable.exe",
    ])
    expect(ok).toEqual([])

    const bad = evaluateLatestAssets(latest, ["niko-buddy_2.17.1_windows_X64.exe"])
    expect(bad).toContain("缺 latest.json")
    expect(bad).toContain("缺 niko-buddy_2.17.1_windows_X64.exe.sig")
    expect(bad).toContain("缺便携版资产 niko-buddy_2.17.1_windows_X64_portable.exe")

    const wrongVersion = evaluateLatestAssets(latest, [
      "latest.json",
      "niko-buddy_2.16.0_windows_X64.exe",
      "niko-buddy_2.16.0_windows_X64.exe.sig",
      "niko-buddy_2.17.1_windows_X64_portable.exe",
    ])
    expect(wrongVersion).toContain("缺版本匹配安装包 niko-buddy_2.17.1_windows_X64.exe")

    expect(evaluateLatestAssets({ ...latest, isPrerelease: true }, ["latest.json"])).toContain(
      "被审 release 标记为 prerelease",
    )
  })

  it("--tag 显式审 prerelease：不把 prerelease 标记当资产问题，资产与 draft 仍照查", () => {
    const pre = rel("v2.23.0", "2026-10-30T15:00:00Z", { isPrerelease: true })
    const assets = [
      "latest.json",
      "niko-buddy_2.23.0_windows_X64.exe",
      "niko-buddy_2.23.0_windows_X64.exe.sig",
      "niko-buddy_2.23.0_windows_X64_portable.exe",
    ]
    expect(evaluateLatestAssets(pre, assets, { allowPrerelease: true })).toEqual([])
    expect(evaluateLatestAssets(pre, assets)).toEqual(["被审 release 标记为 prerelease"])
    expect(evaluateLatestAssets(pre, ["niko-buddy_2.23.0_windows_X64.exe"], { allowPrerelease: true })).toEqual([
      "缺 latest.json",
      "缺 niko-buddy_2.23.0_windows_X64.exe.sig",
    ])
    expect(evaluateLatestAssets({ ...pre, isDraft: true }, assets, { allowPrerelease: true })).toEqual([
      "被审 release 是 draft",
    ])
  })

  it("allowsPrerelease：只有被审 tag 不是 Latest 时才放行 prerelease 标记", () => {
    const releases = [
      rel("v2.22.2", "2026-10-25T00:00:00Z", { isLatest: true }),
      rel("v2.23.0", "2026-10-30T00:00:00Z", { isPrerelease: true }),
    ]
    expect(allowsPrerelease(releases, "v2.23.0")).toBe(true)
    expect(allowsPrerelease(releases, "v2.22.2")).toBe(false)
    // Latest 被误标 prerelease 时，即使用 --tag 显式指定也不放行
    const misMarked = [rel("v2.23.0", "2026-10-30T00:00:00Z", { isPrerelease: true, isLatest: true })]
    expect(allowsPrerelease(misMarked, "v2.23.0")).toBe(false)
  })

  it("enforces _portable.zip starting at v2.37.0 while preserving historical _portable.exe compatibility", () => {
    expect(expectedPortableAssetName("2.36.0")).toBe("niko-buddy_2.36.0_windows_X64_portable.exe")
    expect(expectedPortableAssetName("2.37.0")).toBe("niko-buddy_2.37.0_windows_X64_portable.zip")
    expect(expectedPortableAssetName("3.0.0")).toBe("niko-buddy_3.0.0_windows_X64_portable.zip")

    const v237 = rel("v2.37.0", "2026-12-01T00:00:00Z", { isLatest: true })
    expect(
      evaluateLatestAssets(v237, [
        "latest.json",
        "niko-buddy_2.37.0_windows_X64.exe",
        "niko-buddy_2.37.0_windows_X64.exe.sig",
        "niko-buddy_2.37.0_windows_X64_portable.zip",
      ]),
    ).toEqual([])
    expect(
      evaluateLatestAssets(v237, [
        "latest.json",
        "niko-buddy_2.37.0_windows_X64.exe",
        "niko-buddy_2.37.0_windows_X64.exe.sig",
        "niko-buddy_2.37.0_windows_X64_portable.exe",
      ]),
    ).toContain("缺便携版资产 niko-buddy_2.37.0_windows_X64_portable.zip")
  })

  it("DEF-09 SemVer 分级策略：patch 补丁走快速通道避免豁免膨胀，minor 仍严守周/日/30 天硬门，且审计可统计豁免比", () => {
    expect(classifySemverRelease("v2.48.0")).toBe("minor")
    expect(classifySemverRelease("v2.48.1")).toBe("patch")
    expect(classifySemverRelease("v3.0.0")).toBe("major")
    expect(classifySemverRelease("v2.48.0-rc.1")).toBe("prerelease")

    const policy = { semverTiersFrom: "v2.48.0", patchFastTrack: true, patchThirtyDayLimit: 2 }
    const sameDayPatch = [
      rel("v2.48.0", "2026-12-17T01:00:00Z"),
      rel("v2.48.1", "2026-12-17T06:00:00Z"),
    ]
    // patch 在 SemVer 分级下同日补丁无需豁免即可通过
    const patchGate = evaluateTarget(sameDayPatch, "v2.48.1", [], { policy })
    expect(patchGate.patchFastTrack).toBe(true)
    expect(patchGate.rules).toEqual([])

    // minor 仍严格执行 weekly / same-day 门禁
    const sameDayMinor = [
      rel("v2.48.0", "2026-12-17T01:00:00Z"),
      rel("v2.49.0", "2026-12-17T06:00:00Z"),
    ]
    const minorGate = evaluateTarget(sameDayMinor, "v2.49.0", [], { policy })
    expect(minorGate.rules.map((r) => r.rule)).toContain("same-day-duplicate")

    // patch 超过独立 30 天上限（patchThirtyDayLimit=2）仍会被拦截
    const tooManyPatches = [
      rel("v2.48.1", "2026-12-01T00:00:00Z"),
      rel("v2.48.2", "2026-12-05T00:00:00Z"),
      rel("v2.48.3", "2026-12-10T00:00:00Z"),
    ]
    const patchLimitGate = evaluateTarget(tooManyPatches, "v2.48.3", [], { policy })
    expect(patchLimitGate.rules.map((r) => r.rule)).toEqual(["thirty-day-patch"])

    // patch 超过单日上限（patchDailyLimit=2）会被 same-day-patch 拦截
    const dailyBurstPatches = [
      rel("v2.48.1", "2026-12-17T01:00:00Z"),
      rel("v2.48.2", "2026-12-17T03:00:00Z"),
      rel("v2.48.3", "2026-12-17T06:00:00Z"),
    ]
    const dailyBurstGate = evaluateTarget(dailyBurstPatches, "v2.48.3", [], {
      policy: { ...policy, patchDailyLimit: 2, patchSeventyTwoHourLimit: 4, patchThirtyDayLimit: 8 },
    })
    expect(dailyBurstGate.rules.map((r) => r.rule)).toEqual(["same-day-patch"])

    // patch 超过 72 小时上限（patchSeventyTwoHourLimit=4）会被 seventy-two-hour-patch 拦截
    const burst72hPatches = [
      rel("v2.48.1", "2026-12-15T01:00:00Z"),
      rel("v2.48.2", "2026-12-15T12:00:00Z"),
      rel("v2.48.3", "2026-12-16T01:00:00Z"),
      rel("v2.48.4", "2026-12-16T12:00:00Z"),
      rel("v2.48.5", "2026-12-17T01:00:00Z"),
    ]
    const burst72hGate = evaluateTarget(burst72hPatches, "v2.48.5", [], {
      policy: { ...policy, patchDailyLimit: 2, patchSeventyTwoHourLimit: 4, patchThirtyDayLimit: 8 },
    })
    expect(burst72hGate.rules.map((r) => r.rule)).toEqual(["seventy-two-hour-patch"])

    // auditExemptions 如实统计豁免分布并强制执行 v2.48.0+ 历史冻结棘轮
    const summary = auditExemptions(
      [{ tag: "v2.47.0", scope: ["weekly-stable", "thirty-day-stable"] }],
      sameDayPatch,
      { freezeExemptionsFrom: "v2.48.0", frozenHistoricalExemptionCount: 1 },
    )
    expect(summary.totalEntries).toBe(1)
    expect(summary.byRule["weekly-stable"]).toBe(1)
    expect(summary.exemptionRatio).toBe(0.5)
    expect(summary.violations).toEqual([])

    const inflated = auditExemptions(
      [
        { tag: "v2.47.0", scope: ["weekly-stable"] },
        { tag: "v2.48.0", scope: ["weekly-stable"] },
      ],
      sameDayPatch,
      { freezeExemptionsFrom: "v2.48.0", frozenHistoricalExemptionCount: 1 },
    )
    expect(inflated.violations.length).toBe(2)
    expect(inflated.violations[0]).toContain("冻结上限")
    expect(inflated.violations[1]).toContain("v2.48.0")
  })
})

describe("evaluateDraftPromotion：草稿晋升模拟（不发布）", () => {
  const exe = "niko-buddy_2.24.0_windows_X64.exe"
  const fullAssets = ["latest.json", exe, `${exe}.sig`, "niko-buddy_2.24.0_windows_X64_portable.exe"]

  it("唯一未公开 stable 草稿 + 四资产齐全 → 模拟晋升后按 stable 节奏评估", () => {
    const releases = [
      rel("v2.23.0", "2026-11-01T00:00:00Z", { isLatest: true }),
      rel("v2.24.0", null, { isDraft: true }),
    ]
    const { gate, assetProblems } = evaluateDraftPromotion(releases, "v2.24.0", fullAssets, "2026-11-20T00:00:00Z")
    expect(assetProblems).toEqual([])
    expect(gate.tag).toBe("v2.24.0")
    expect(gate.missing).not.toBe(true)
    // 草稿本身不计入 stable 历史审计
    const history = auditHistory(releases)
    expect(history.stableTotal).toBe(1)
  })

  it("缺 portable 资产 / 已发布目标 / 邻近 stable 同周日触发 → 如实拒绝", () => {
    const draft = rel("v2.24.0", null, { isDraft: true })
    const nearby = rel("v2.23.0", "2026-11-19T00:00:00Z", { isLatest: true })
    // 缺 portable → asset problem
    const missing = evaluateDraftPromotion([nearby, draft], "v2.24.0", ["latest.json", exe, `${exe}.sig`], "2026-11-20T00:00:00Z")
    expect(missing.assetProblems.some((p) => p.includes("portable"))).toBe(true)
    // 同日/同周已有 stable → gate 报节奏违规（非 missing）
    const blocked = evaluateDraftPromotion([nearby, draft], "v2.24.0", fullAssets, "2026-11-20T00:00:00Z")
    expect(blocked.gate.rules.length).toBeGreaterThan(0)
    // 已发布目标不属于草稿晋升
    const published = evaluateDraftPromotion([rel("v2.24.0", "2026-11-01T00:00:00Z")], "v2.24.0", fullAssets, "2026-11-20T00:00:00Z")
    expect(published.assetProblems).toEqual(["Expected one unpublished stable release draft"])
  })

  it("accepts Windows x64 + supply-chain release draft assets while still rejecting unknown or duplicate assets", () => {
    const releases = [
      rel("v2.47.0", "2026-11-01T00:00:00Z", { isLatest: true }),
      rel("v2.48.2", null, { isDraft: true }),
    ]
    const supplyChainAssets = [
      "latest.json",
      "niko-buddy_2.48.2_windows_X64.exe",
      "niko-buddy_2.48.2_windows_X64.exe.sig",
      "niko-buddy_2.48.2_windows_X64_portable.zip",
      "SHA256SUMS.txt",
      "niko-buddy_2.48.2_sbom.cdx.json",
    ]
    const ok = evaluateDraftPromotion(releases, "v2.48.2", supplyChainAssets, "2026-12-20T00:00:00Z")
    expect(ok.assetProblems).toEqual([])
    const rogue = evaluateDraftPromotion(releases, "v2.48.2", [...supplyChainAssets, "rogue.bin"], "2026-12-20T00:00:00Z")
    expect(rogue.assetProblems).toEqual(["Unexpected draft asset set"])

    // Post-v2.48.2 stable releases enforce mandatory Windows x64 + SBOM + SHA256SUMS assets
    const nextReleases = [
      rel("v2.48.2", "2026-12-18T00:00:00Z", { isLatest: true }),
      rel("v2.49.0", null, { isDraft: true }),
    ]
    const windowsOnlyNext = [
      "latest.json",
      "niko-buddy_2.49.0_windows_X64.exe",
      "niko-buddy_2.49.0_windows_X64.exe.sig",
      "niko-buddy_2.49.0_windows_X64_portable.zip",
    ]
    const missingSupplyChain = evaluateDraftPromotion(nextReleases, "v2.49.0", windowsOnlyNext, "2026-12-28T00:00:00Z")
    expect(missingSupplyChain.assetProblems).toContain("Missing SHA256SUMS.txt")
    expect(missingSupplyChain.assetProblems).toContain("Missing niko-buddy_2.49.0_sbom.cdx.json")

    const fullNextAssets = [
      ...windowsOnlyNext,
      "SHA256SUMS.txt",
      "niko-buddy_2.49.0_sbom.cdx.json",
    ]
    expect(evaluateDraftPromotion(nextReleases, "v2.49.0", fullNextAssets, "2026-12-28T00:00:00Z").assetProblems).toEqual([])
    expect(evaluateLatestAssets(rel("v2.49.0", "2026-12-28T00:00:00Z", { isLatest: true }), windowsOnlyNext)).toContain(
      "缺跨平台发布资产 SHA256SUMS.txt",
    )
    expect(evaluateLatestAssets(rel("v2.49.0", "2026-12-28T00:00:00Z", { isLatest: true }), fullNextAssets)).toEqual([])
  })

  it("paginated draft read: cross-page stable draft → ID-bound assets, 上传不完整 fail-closed", () => {
    const releases = readDraftReleasePages([
      [{ id: 7, tag_name: "v2.23.0", draft: false, prerelease: false, published_at: "2026-11-01T00:00:00Z" }],
      [{ id: 9, tag_name: "v2.24.0", draft: true, prerelease: false, published_at: null }],
    ])
    const draft = releases.find((r) => r.id === 9)
    expect(draft?.isDraft).toBe(true)
    expect(releases.find((r) => r.id === 7)?.isLatest).toBe(false)

    const assetPages = [
      [
        { name: "latest.json", state: "uploaded", size: 1, digest: "sha256:" + "a".repeat(64) },
        { name: exe, state: "uploaded", size: 1, digest: "sha256:" + "a".repeat(64) },
      ],
      [
        { name: `${exe}.sig`, state: "uploaded", size: 1, digest: "sha256:" + "a".repeat(64) },
        { name: "niko-buddy_2.24.0_windows_X64_portable.exe", state: "uploaded", size: 1, digest: "sha256:" + "a".repeat(64) },
      ],
    ]
    const names = readDraftAssetPages(assetPages)
    const { assetProblems } = evaluateDraftPromotion(releases, "v2.24.0", names, "2026-11-20T00:00:00Z")
    expect(assetProblems).toEqual([])
    // pending state is not stable history
    const history = auditHistory(releases)
    expect(history.stableTotal).toBe(1)
    // fail-closed: pending state or missing digest both reject
    expect(() => readDraftAssetPages([[{ name: exe, state: "new", size: 1, digest: "sha256:" + "a".repeat(64) }]])).toThrow("Incomplete GitHub draft asset metadata")
    expect(() => readDraftAssetPages([[{ name: exe, state: "uploaded", size: 1 }]])).toThrow("Incomplete GitHub draft asset metadata")
  })

  it("refuses a published row without a publication timestamp", () => {
    expect(() => readDraftReleasePages([[{ id: 7, tag_name: "v2.23.0", draft: false, prerelease: false, published_at: null }]])).toThrow("Invalid GitHub release metadata")
  })

  it.each(["matched", "mismatch", "unavailable"])("checks the exact remote tag before allowing draft promotion: %s", (tagState) => {
    const tag = "v2.24.0"
    const ref = `refs/tags/${tag}`
    const localTag = "a".repeat(40)
    const repo = "Smith-106/niko-buddy"
    const run = vi.fn((cmd, args) => {
      if (cmd === "git") return args[0] === "merge-base" ? "" : localTag
      if (args.includes(`repos/${repo}/releases?per_page=100`)) {
        return JSON.stringify([[{ id: 9, tag_name: tag, draft: true, prerelease: false, published_at: null }]])
      }
      if (args.includes(`repos/${repo}/releases/9/assets?per_page=100`)) {
        return JSON.stringify([fullAssets.map(name => ({ name, state: "uploaded", size: 1, digest: "sha256:" + "b".repeat(64) }))])
      }
      if (args.includes(`repos/${repo}/git/ref/tags/${tag}`) && tagState !== "unavailable") {
        return JSON.stringify({ ref, object: { sha: tagState === "matched" ? localTag : "c".repeat(40) } })
      }
      throw new Error("synthetic ref lookup failure")
    })
    expect(main(["--tag", tag, "--draft-promotion", "--json"], run)).toBe(tagState === "matched" ? 0 : 1)
    expect(run).toHaveBeenCalledWith("git", ["merge-base", "--is-ancestor", `${ref}^{commit}`, "refs/remotes/smith/master"])
    expect(run).toHaveBeenCalledWith("gh", ["api", `repos/${repo}/git/ref/tags/${tag}`])
  })

  it.each([null, "not-a-date"])("refuses invalid published timestamps before evaluating cadence: %s", (publishedAt) => {
    const run = vi.fn(() => JSON.stringify([[{ tag_name: "v2.24.0", draft: false, prerelease: false, published_at: publishedAt }]]))
    expect(main(["--tag", "v2.24.0"], run)).toBe(2)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it("fails on a missing target instead of passing an empty audit", () => {
    const repo = "Smith-106/niko-buddy"
    const run = vi.fn((cmd, args) => {
      if (args.includes(`repos/${repo}/releases?per_page=100`)) {
        return JSON.stringify([[{ tag_name: "v2.23.0", draft: false, prerelease: false, published_at: "2026-11-01T00:00:00Z" }]])
      }
      if (args.includes(`repos/${repo}/releases/latest`)) {
        return JSON.stringify({ tag_name: "v2.23.0" })
      }
      throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`)
    })
    const sleep = vi.fn()
    expect(main(["--tag", "v2.24.0"], run, { sleep })).toBe(1)
    expect(run).toHaveBeenCalledTimes(5)
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([2000, 4000, 8000])
  })

  it("rejects a missing option value before starting any command", () => {
    const run = vi.fn()
    expect(main(["--tag", "--json"], run)).toBe(2)
    expect(main(["--base-ref", "--json"], run)).toBe(2)
    expect(run).not.toHaveBeenCalled()
  })
})

describe("paginated published releases & base-ref resolution", () => {
  const repo = "Smith-106/niko-buddy"
  const fullAssets = (ver) => [
    "latest.json",
    `niko-buddy_${ver}_windows_X64.exe`,
    `niko-buddy_${ver}_windows_X64.exe.sig`,
    `niko-buddy_${ver}_windows_X64_portable.exe`,
  ]

  it("merges multi-page published releases and marks isLatest from /releases/latest", () => {
    const merged = readPublishedReleasePages(
      [
        [
          { tag_name: "v2.25.0", draft: false, prerelease: false, published_at: "2026-11-20T00:00:00Z" },
          { tag_name: "v2.26.0", draft: true, prerelease: false, published_at: null },
        ],
        [
          { tag_name: "v2.24.0", draft: false, prerelease: false, published_at: "2026-11-01T00:00:00Z" },
          { tag_name: "v2.23.0", draft: false, prerelease: true, published_at: "2026-10-20T00:00:00Z" },
        ],
      ],
      "v2.25.0",
    )
    expect(merged).toHaveLength(4)
    expect(merged.find((r) => r.tagName === "v2.25.0")?.isLatest).toBe(true)
    expect(merged.find((r) => r.tagName === "v2.24.0")?.isLatest).toBe(false)
    expect(merged.find((r) => r.tagName === "v2.26.0")?.isLatest).toBe(false)

    // 跨页审计：page 1 和 page 2 同周发两个 stable → 合并后能正确抓出 weekly-stable 违规
    const sha = "a".repeat(40)
    const run = vi.fn((cmd, args) => {
      if (cmd === "gh" && args.includes(`repos/${repo}/releases?per_page=100`)) {
        return JSON.stringify([
          [{ tag_name: "v2.25.0", draft: false, prerelease: false, published_at: "2026-11-18T10:00:00Z" }],
          [{ tag_name: "v2.24.0", draft: false, prerelease: false, published_at: "2026-11-17T10:00:00Z" }],
        ])
      }
      if (cmd === "gh" && args.includes(`repos/${repo}/releases/latest`)) {
        return JSON.stringify({ tag_name: "v2.25.0" })
      }
      if (cmd === "gh" && args[0] === "release" && args[1] === "view") {
        return JSON.stringify({ assets: fullAssets("2.25.0").map((name) => ({ name })) })
      }
      if (cmd === "gh" && args.includes(`repos/${repo}/git/ref/tags/v2.25.0`)) {
        return JSON.stringify({ ref: "refs/tags/v2.25.0", object: { sha } })
      }
      if (cmd === "git") return args[0] === "merge-base" ? "" : sha
      throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`)
    })
    expect(main(["--json"], run)).toBe(1)
    expect(run).toHaveBeenCalledWith("gh", ["api", "--paginate", "--slurp", `repos/${repo}/releases?per_page=100`])
    expect(run).toHaveBeenCalledWith("gh", ["api", `repos/${repo}/releases/latest`])
  })

  it("falls back to refs/remotes/origin/master when smith/master is absent", () => {
    const runProbe = vi.fn((_cmd, args) => {
      if (args[2] === "refs/remotes/smith/master") throw new Error("not found")
      if (args[2] === "refs/remotes/origin/master") return "a".repeat(40)
      throw new Error(`unexpected probe: ${args.join(" ")}`)
    })
    expect(resolveBaseRef(null, false, runProbe)).toBe("refs/remotes/origin/master")
    expect(runProbe).toHaveBeenNthCalledWith(1, "git", ["rev-parse", "--verify", "refs/remotes/smith/master"])
    expect(runProbe).toHaveBeenNthCalledWith(2, "git", ["rev-parse", "--verify", "refs/remotes/origin/master"])

    // 两者均不存在时兜底 refs/remotes/smith/master
    const runEmpty = vi.fn(() => {
      throw new Error("not found")
    })
    expect(resolveBaseRef(null, false, runEmpty)).toBe("refs/remotes/smith/master")

    // main() 端到端验证回退 origin/master
    const sha = "a".repeat(40)
    const runMain = vi.fn((cmd, args) => {
      if (cmd === "gh" && args.includes(`repos/${repo}/releases?per_page=100`)) {
        return JSON.stringify([[{ tag_name: "v2.25.0", draft: false, prerelease: false, published_at: "2026-11-20T00:00:00Z" }]])
      }
      if (cmd === "gh" && args.includes(`repos/${repo}/releases/latest`)) {
        return JSON.stringify({ tag_name: "v2.25.0" })
      }
      if (cmd === "gh" && args[0] === "release" && args[1] === "view") {
        return JSON.stringify({ assets: fullAssets("2.25.0").map((name) => ({ name })) })
      }
      if (cmd === "gh" && args.includes(`repos/${repo}/git/ref/tags/v2.25.0`)) {
        return JSON.stringify({ ref: "refs/tags/v2.25.0", object: { sha } })
      }
      if (cmd === "git" && args[0] === "rev-parse" && args[2] === "refs/remotes/smith/master") {
        throw new Error("missing smith remote")
      }
      if (cmd === "git") return sha
      throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`)
    })
    expect(main(["--json"], runMain)).toBe(0)
    expect(runMain).toHaveBeenCalledWith("git", ["merge-base", "--is-ancestor", "refs/tags/v2.25.0^{commit}", "refs/remotes/origin/master"])
  })

  it("honors explicit --base-ref override without probing remote defaults", () => {
    const runUnused = vi.fn()
    expect(resolveBaseRef("refs/heads/release-main", false, runUnused)).toBe("refs/heads/release-main")
    expect(runUnused).not.toHaveBeenCalled()

    const sha = "a".repeat(40)
    const runMain = vi.fn((cmd, args) => {
      if (cmd === "gh" && args.includes(`repos/${repo}/releases?per_page=100`)) {
        return JSON.stringify([[{ tag_name: "v2.25.0", draft: false, prerelease: false, published_at: "2026-11-20T00:00:00Z" }]])
      }
      if (cmd === "gh" && args.includes(`repos/${repo}/releases/latest`)) {
        return JSON.stringify({ tag_name: "v2.25.0" })
      }
      if (cmd === "gh" && args[0] === "release" && args[1] === "view") {
        return JSON.stringify({ assets: fullAssets("2.25.0").map((name) => ({ name })) })
      }
      if (cmd === "gh" && args.includes(`repos/${repo}/git/ref/tags/v2.25.0`)) {
        return JSON.stringify({ ref: "refs/tags/v2.25.0", object: { sha } })
      }
      if (cmd === "git") return sha
      throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`)
    })
    expect(main(["--tag", "v2.25.0", "--base-ref", "refs/heads/release-main", "--json"], runMain)).toBe(0)
    expect(runMain).toHaveBeenCalledWith("git", ["merge-base", "--is-ancestor", "refs/tags/v2.25.0^{commit}", "refs/heads/release-main"])
    expect(runMain).not.toHaveBeenCalledWith("git", ["rev-parse", "--verify", "refs/remotes/smith/master"])
    expect(runMain).not.toHaveBeenCalledWith("git", ["rev-parse", "--verify", "refs/remotes/origin/master"])
  })

  it("skips untagged GitHub drafts without crashing in both published and draft readers", () => {
    const published = readPublishedReleasePages(
      [[
        { tag_name: "", draft: true, prerelease: false, published_at: null },
        { tag_name: null, draft: true, prerelease: false, published_at: null },
        { tag_name: "v2.25.0", draft: false, prerelease: false, published_at: "2026-11-20T00:00:00Z" },
      ]],
      "v2.25.0",
    )
    expect(published).toHaveLength(1)
    expect(published[0].tagName).toBe("v2.25.0")

    const drafts = readDraftReleasePages([[
      { id: 1, tag_name: "", draft: true, prerelease: false, published_at: null },
      { id: 2, tag_name: "v2.26.0", draft: true, prerelease: false, published_at: null },
    ]])
    expect(drafts).toHaveLength(1)
    expect(drafts[0].tagName).toBe("v2.26.0")
  })

  it("fails closed on non-draft release when local tag is missing or remote tag mismatches", () => {
    const sha = "a".repeat(40)
    const runMissingLocal = vi.fn((cmd, args) => {
      if (cmd === "gh" && args.includes(`repos/${repo}/releases?per_page=100`)) {
        return JSON.stringify([[{ tag_name: "v2.25.0", draft: false, prerelease: false, published_at: "2026-11-20T00:00:00Z" }]])
      }
      if (cmd === "gh" && args.includes(`repos/${repo}/releases/latest`)) {
        return JSON.stringify({ tag_name: "v2.25.0" })
      }
      if (cmd === "gh" && args[0] === "release" && args[1] === "view") {
        return JSON.stringify({ assets: fullAssets("2.25.0").map((name) => ({ name })) })
      }
      if (cmd === "git") throw new Error("unknown revision")
      throw new Error(`unexpected: ${cmd} ${args.join(" ")}`)
    })
    expect(main(["--json"], runMissingLocal)).toBe(1)

    const runMismatchRemote = vi.fn((cmd, args) => {
      if (cmd === "gh" && args.includes(`repos/${repo}/releases?per_page=100`)) {
        return JSON.stringify([[{ tag_name: "v2.25.0", draft: false, prerelease: false, published_at: "2026-11-20T00:00:00Z" }]])
      }
      if (cmd === "gh" && args.includes(`repos/${repo}/releases/latest`)) {
        return JSON.stringify({ tag_name: "v2.25.0" })
      }
      if (cmd === "gh" && args[0] === "release" && args[1] === "view") {
        return JSON.stringify({ assets: fullAssets("2.25.0").map((name) => ({ name })) })
      }
      if (cmd === "gh" && args.includes(`repos/${repo}/git/ref/tags/v2.25.0`)) {
        return JSON.stringify({ ref: "refs/tags/v2.25.0", object: { sha: "b".repeat(40) } })
      }
      if (cmd === "git") return sha
      throw new Error(`unexpected: ${cmd} ${args.join(" ")}`)
    })
    expect(main(["--json"], runMismatchRemote)).toBe(1)
  })

  it("emits valid JSON payload on all --json early-return error paths", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    try {
      // 1. parseArgs error
      expect(main(["--tag", "--json"], vi.fn())).toBe(2)
      expect(JSON.parse(logSpy.mock.calls.at(-1)[0])).toMatchObject({ ok: false, exitCode: 2 })

      // 2. invalid --draft-promotion args
      expect(main(["--draft-promotion", "--json"], vi.fn())).toBe(2)
      expect(JSON.parse(logSpy.mock.calls.at(-1)[0])).toMatchObject({ ok: false, exitCode: 2 })

      // 3. gh read failure
      expect(main(["--json"], vi.fn(() => { throw new Error("gh offline") }))).toBe(2)
      expect(JSON.parse(logSpy.mock.calls.at(-1)[0])).toMatchObject({ ok: false, exitCode: 2 })

      // 4. missing targetTag (no latest and no --tag)
      expect(
        main(
          ["--json"],
          vi.fn((_cmd, args) => {
            if (args.includes(`repos/${repo}/releases?per_page=100`)) return JSON.stringify([[]])
            throw new Error("404 Not Found")
          }),
        ),
      ).toBe(2)
      expect(JSON.parse(logSpy.mock.calls.at(-1)[0])).toMatchObject({ ok: false, exitCode: 2 })

      // 5. missing target release
      expect(
        main(
          ["--tag", "v9.9.9", "--json"],
          vi.fn((_cmd, args) => {
            if (args.includes(`repos/${repo}/releases?per_page=100`)) {
              return JSON.stringify([[{ tag_name: "v2.25.0", draft: false, prerelease: false, published_at: "2026-11-20T00:00:00Z" }]])
            }
            return JSON.stringify({ tag_name: "v2.25.0" })
          }),
          { sleep: vi.fn() },
        ),
      ).toBe(1)
      expect(JSON.parse(logSpy.mock.calls.at(-1)[0])).toMatchObject({ ok: false, exitCode: 1, tag: "v9.9.9" })
    } finally {
      logSpy.mockRestore()
    }
  })

  it("falls back to single-tag gh release view with backoff when --draft-promotion omits the draft from paginated list", () => {
    const sha = "a".repeat(40)
    const tag = "v2.24.0"
    const ver = "2.24.0"
    const draftAssets = [
      "latest.json",
      `niko-buddy_${ver}_windows_X64.exe`,
      `niko-buddy_${ver}_windows_X64.exe.sig`,
      `niko-buddy_${ver}_windows_X64_portable.exe`,
    ]
    let viewAttempt = 0
    const sleep = vi.fn()
    const run = vi.fn((cmd, args) => {
      if (cmd === "git") return args[0] === "merge-base" ? "" : sha
      if (args.includes(`repos/${repo}/releases?per_page=100`)) {
        return JSON.stringify([[{ id: 10, tag_name: "v2.23.0", draft: false, prerelease: false, published_at: "2026-11-01T00:00:00Z" }]])
      }
      if (cmd === "gh" && args[0] === "release" && args[1] === "view") {
        viewAttempt += 1
        if (viewAttempt === 1) throw new Error("transient 502")
        return JSON.stringify({
          databaseId: 99,
          tagName: tag,
          isDraft: true,
          isPrerelease: false,
          publishedAt: "0001-01-01T00:00:00Z",
          createdAt: "2026-12-01T00:00:00Z",
        })
      }
      if (args.includes(`repos/${repo}/releases/99/assets?per_page=100`)) {
        return JSON.stringify([draftAssets.map((name) => ({ name, state: "uploaded", size: 10, digest: "sha256:" + "a".repeat(64) }))])
      }
      if (args.includes(`repos/${repo}/git/ref/tags/${tag}`)) {
        return JSON.stringify({ ref: `refs/tags/${tag}`, object: { sha } })
      }
      throw new Error(`unexpected: ${cmd} ${args.join(" ")}`)
    })

    expect(main(["--tag", tag, "--draft-promotion", "--json"], run, { sleep })).toBe(0)
    expect(viewAttempt).toBe(2)
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([2000, 4000])
  })

  it("falls back to single-tag gh release view in published mode and preserves isLatest", () => {
    const sha = "a".repeat(40)
    const sleep = vi.fn()
    const run = vi.fn((cmd, args) => {
      if (cmd === "git") return args[0] === "merge-base" ? "" : sha
      if (args.includes(`repos/${repo}/releases?per_page=100`)) {
        return JSON.stringify([[{ tag_name: "v2.24.0", draft: false, prerelease: false, published_at: "2026-11-01T00:00:00Z" }]])
      }
      if (args.includes(`repos/${repo}/releases/latest`)) {
        return JSON.stringify({ tag_name: "v2.25.0" })
      }
      if (cmd === "gh" && args[0] === "release" && args[1] === "view" && args.includes("databaseId,tagName,isDraft,isPrerelease,publishedAt,createdAt")) {
        return JSON.stringify({
          databaseId: 105,
          tagName: "v2.25.0",
          isDraft: false,
          isPrerelease: false,
          publishedAt: "2026-11-20T00:00:00Z",
          createdAt: "2026-11-20T00:00:00Z",
        })
      }
      if (cmd === "gh" && args[0] === "release" && args[1] === "view" && args.includes("assets")) {
        return JSON.stringify({ assets: fullAssets("2.25.0").map((name) => ({ name })) })
      }
      if (args.includes(`repos/${repo}/git/ref/tags/v2.25.0`)) {
        return JSON.stringify({ ref: "refs/tags/v2.25.0", object: { sha } })
      }
      throw new Error(`unexpected: ${cmd} ${args.join(" ")}`)
    })

    expect(main(["--tag", "v2.25.0", "--json"], run, { sleep })).toBe(0)
    expect(sleep).toHaveBeenCalledTimes(1)
  })

  it("lookupSingleReleaseByTag retries 3 times with backoff and returns null fail-closed", () => {
    const sleep = vi.fn()
    const run = vi.fn(() => {
      throw new Error("release not found")
    })
    expect(lookupSingleReleaseByTag(repo, "v9.9.9", { run, sleep })).toBeNull()
    expect(run).toHaveBeenCalledTimes(3)
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([2000, 4000, 8000])
  })

  it("propagates SemVer patchFastTrack policy in --draft-promotion main() execution", () => {
    const sha = "a".repeat(40)
    const tag = "v2.48.1"
    const patchAssets = [
      "latest.json",
      "niko-buddy_2.48.1_windows_X64.exe",
      "niko-buddy_2.48.1_windows_X64.exe.sig",
      "niko-buddy_2.48.1_windows_X64_portable.zip",
    ]
    const nowIso = new Date().toISOString()
    const run = vi.fn((cmd, args) => {
      if (cmd === "git") return args[0] === "merge-base" ? "" : sha
      if (args.includes(`repos/${repo}/releases?per_page=100`)) {
        return JSON.stringify([
          [
            { id: 480, tag_name: "v2.48.0", draft: false, prerelease: false, published_at: nowIso },
            { id: 481, tag_name: tag, draft: true, prerelease: false, published_at: null },
          ],
        ])
      }
      if (args.includes(`repos/${repo}/releases/481/assets?per_page=100`)) {
        return JSON.stringify([
          patchAssets.map((name) => ({ name, state: "uploaded", size: 10, digest: "sha256:" + "d".repeat(64) })),
        ])
      }
      if (args.includes(`repos/${repo}/git/ref/tags/${tag}`)) {
        return JSON.stringify({ ref: `refs/tags/${tag}`, object: { sha } })
      }
      throw new Error(`unexpected: ${cmd} ${args.join(" ")}`)
    })

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    try {
      expect(main(["--tag", tag, "--draft-promotion", "--json"], run)).toBe(0)
      const parsed = JSON.parse(logSpy.mock.calls.at(-1)[0])
      expect(parsed.ok).toBe(true)
      expect(parsed.gate.patchFastTrack).toBe(true)
      expect(parsed.gate.rules).toEqual([])
    } finally {
      logSpy.mockRestore()
    }
  })

  it("enforces same-day-total-stable cap when minor + patches exceed 2 stables in one UTC day", () => {
    const policy = { semverTiersFrom: "v2.48.0", patchFastTrack: true, patchDailyLimit: 2 }
    const mixedDay = [
      { tagName: "v2.48.0", isDraft: false, isPrerelease: false, publishedAt: "2026-12-18T01:00:00Z" },
      { tagName: "v2.48.1", isDraft: false, isPrerelease: false, publishedAt: "2026-12-18T05:00:00Z" },
      { tagName: "v2.48.2", isDraft: false, isPrerelease: false, publishedAt: "2026-12-18T09:00:00Z" },
    ]
    const gate = evaluateTarget(mixedDay, "v2.48.2", [], { policy })
    expect(gate.rules.map((r) => r.rule)).toContain("same-day-total-stable")
  })

  it("supports --simulate-tag for prospective pre-release cadence validation", () => {
    const sha = "b".repeat(40)
    const run = vi.fn((cmd, args) => {
      if (cmd === "git") return args[0] === "merge-base" ? "" : sha
      if (args.includes(`repos/${repo}/releases?per_page=100`)) {
        return JSON.stringify([
          [{ id: 480, tag_name: "v2.48.0", draft: false, prerelease: false, published_at: "2026-12-01T00:00:00Z" }],
        ])
      }
      if (args.includes(`repos/${repo}/releases/latest`)) {
        return JSON.stringify({ tag_name: "v2.48.0" })
      }
      throw new Error(`unexpected: ${cmd} ${args.join(" ")}`)
    })
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    try {
      expect(main(["--simulate-tag", "v2.48.1", "--json"], run, { now: "2026-12-18T12:00:00Z" })).toBe(0)
      const parsed = JSON.parse(logSpy.mock.calls.at(-1)[0])
      expect(parsed.ok).toBe(true)
      expect(parsed.simulated).toBe(true)
      expect(parsed.tag).toBe("v2.48.1")
    } finally {
      logSpy.mockRestore()
    }
  })

  it("supports SemVer minor cadence decoupling (excludes patch, weekly<=2, 30d<=12, same-day-duplicate=0)", () => {
    const policy = {
      semverTiersFrom: "v2.48.0",
      patchFastTrack: true,
      patchDailyLimit: 2,
      patchSeventyTwoHourLimit: 4,
      patchThirtyDayLimit: 8,
      minorCountExcludesPatch: true,
      minorWeeklyLimit: 2,
      minorThirtyDayLimit: 12,
    }

    // 同一 ISO 周内有 2 个 minor + 2 个 patch：剥离 patch 后 minor 计数 = 2 <= 2，放行
    const weekWithPatches = [
      rel("v2.47.0", "2026-12-16T00:00:00Z"),
      rel("v2.47.1", "2026-12-17T00:00:00Z"),
      rel("v2.48.2", "2026-12-18T00:00:00Z"),
      rel("v2.49.0", "2026-12-20T00:00:00Z"),
    ]
    expect(evaluateTarget(weekWithPatches, "v2.49.0", [], { policy }).rules).toEqual([])

    // 同一 ISO 周内第 3 个 minor 被 weekly-stable 拦截
    const threeMinorsInWeek = [
      rel("v2.48.0", "2026-12-15T00:00:00Z"),
      rel("v2.49.0", "2026-12-17T00:00:00Z"),
      rel("v2.50.0", "2026-12-19T00:00:00Z"),
    ]
    expect(evaluateTarget(threeMinorsInWeek, "v2.50.0", [], { policy }).rules.map((r) => r.rule)).toContain("weekly-stable")

    // 同日 2 个 minor 依然被 same-day-duplicate 严格拦截
    const sameDayMinors = [
      rel("v2.48.0", "2026-12-20T01:00:00Z"),
      rel("v2.49.0", "2026-12-20T06:00:00Z"),
    ]
    expect(evaluateTarget(sameDayMinors, "v2.49.0", [], { policy }).rules.map((r) => r.rule)).toContain("same-day-duplicate")

    // 30 天内第 13 个 minor 被 thirty-day-stable 拦截
    const thirteenMinors = Array.from({ length: 13 }, (_, idx) => {
      const day = String(idx + 1).padStart(2, "0")
      return rel(`v2.${48 + idx}.0`, `2026-12-${day}T00:00:00Z`)
    })
    expect(evaluateTarget(thirteenMinors, "v2.60.0", [], { policy }).rules.map((r) => r.rule)).toContain("thirty-day-stable")

    // 低于 semverTiersFrom 的历史 tag 不享受新配额（同周 2 个 minor 仍报 weekly-stable）
    const historicalMinors = [
      rel("v2.46.0", "2026-12-01T00:00:00Z"),
      rel("v2.47.0", "2026-12-03T00:00:00Z"),
    ]
    expect(evaluateTarget(historicalMinors, "v2.47.0", [], { policy }).rules.map((r) => r.rule)).toContain("weekly-stable")

    // 同一天 1 minor + 2 patch 触发 same-day-total-stable
    const overloadedDay = [
      rel("v2.48.1", "2026-12-20T01:00:00Z"),
      rel("v2.48.2", "2026-12-20T03:00:00Z"),
      rel("v2.49.0", "2026-12-20T06:00:00Z"),
    ]
    expect(evaluateTarget(overloadedDay, "v2.49.0", [], { policy }).rules.map((r) => r.rule)).toContain("same-day-total-stable")
  })
})
