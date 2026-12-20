import { describe, expect, it } from "vitest"
import {
  buildRollbackCommands,
  parseRollbackArgs,
  runRollback,
  validateRollbackPlan,
} from "./rollback-release.mjs"

describe("rollback-release (D9.4 post-release Latest repin)", () => {
  const goodRelease = {
    tagName: "v2.48.2",
    isDraft: false,
    isPrerelease: false,
    assets: [
      { name: "niko-buddy_2.48.2_windows_X64.exe" },
      { name: "niko-buddy_2.48.2_windows_X64.exe.sig" },
      { name: "latest.json" },
    ],
  }
  const brokenRelease = {
    tagName: "v2.48.3",
    isDraft: false,
    isPrerelease: false,
    assets: [{ name: "latest.json" }],
  }

  it("parses flags defaulting to safe dry-run mode", () => {
    expect(parseRollbackArgs(["--target-tag", "v2.48.2", "--broken-tag", "v2.48.3"])).toEqual({
      targetTag: "v2.48.2",
      brokenTag: "v2.48.3",
      repo: "Smith-106/niko-buddy",
      execute: false,
    })
    expect(parseRollbackArgs(["--target-tag", "v2.48.2", "--execute"]).execute).toBe(true)
  })

  it("validates healthy target release and rejects draft, prerelease, or missing updater assets", () => {
    expect(
      validateRollbackPlan({
        targetTag: "v2.48.2",
        brokenTag: "v2.48.3",
        repo: "Smith-106/niko-buddy",
        targetRelease: goodRelease,
        brokenRelease,
      }),
    ).toMatchObject({ ok: true, targetTag: "v2.48.2", brokenTag: "v2.48.3", targetAssetsCount: 3 })

    expect(() =>
      validateRollbackPlan({
        targetTag: "v2.48.2",
        brokenTag: "",
        repo: "Smith-106/niko-buddy",
        targetRelease: { ...goodRelease, isDraft: true },
        brokenRelease: null,
      }),
    ).toThrow("still a draft")

    expect(() =>
      validateRollbackPlan({
        targetTag: "v2.48.2",
        brokenTag: "",
        repo: "Smith-106/niko-buddy",
        targetRelease: { ...goodRelease, assets: [{ name: "niko-buddy_2.48.2_windows_X64.exe" }] },
        brokenRelease: null,
      }),
    ).toThrow("missing latest.json")
  })

  it("builds deterministic gh commands and executes only when --execute is passed", () => {
    expect(
      buildRollbackCommands({ targetTag: "v2.48.2", brokenTag: "v2.48.3", repo: "Smith-106/niko-buddy" }),
    ).toEqual([
      ["release", "edit", "v2.48.3", "--repo", "Smith-106/niko-buddy", "--prerelease", "--latest=false"],
      ["release", "edit", "v2.48.2", "--repo", "Smith-106/niko-buddy", "--latest"],
    ])

    const calls = []
    const logs = []
    const mockExec = (bin, args) => {
      calls.push([bin, args])
      if (args[1] === "view") {
        const tag = args[2]
        return JSON.stringify(tag === "v2.48.2" ? goodRelease : brokenRelease)
      }
      return ""
    }

    const dryExit = runRollback(["--target-tag", "v2.48.2", "--broken-tag", "v2.48.3"], {
      exec: mockExec,
      log: (s) => logs.push(s),
    })
    expect(dryExit).toBe(0)
    expect(calls.filter(([, a]) => a[1] === "edit")).toHaveLength(0)

    const execExit = runRollback(["--target-tag", "v2.48.2", "--broken-tag", "v2.48.3", "--execute"], {
      exec: mockExec,
      log: (s) => logs.push(s),
    })
    expect(execExit).toBe(0)
    expect(calls.filter(([, a]) => a[1] === "edit")).toHaveLength(2)
  })
})
