// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"
import { createEmptyPacingBlueprintStore } from "../planning/pacing-blueprint"
import {
  archiveStoryBranch,
  compareStoryBranches,
  createStoryBranch,
  listStoryBranches,
  previewBranchPromoteDiff,
  promoteStoryBranchWithCas,
  type StoryBranchFsDeps,
} from "./story-branch-sandbox"

interface VirtualFs {
  files: Map<string, string>
  dirs: Set<string>
  writtenPaths: string[]
  deps: StoryBranchFsDeps
}

function createVirtualFs(initialFiles: Record<string, string>): VirtualFs {
  const files = new Map<string, string>()
  const dirs = new Set<string>()
  const writtenPaths: string[] = []

  const addParentDirs = (filePath: string) => {
    const parts = filePath.split("/")
    for (let i = 1; i < parts.length; i += 1) {
      const dir = parts.slice(0, i).join("/")
      if (dir) dirs.add(dir)
    }
  }

  for (const [k, v] of Object.entries(initialFiles)) {
    const norm = k.replace(/\\/g, "/")
    files.set(norm, v)
    addParentDirs(norm)
  }

  const deps: StoryBranchFsDeps = {
    async readFile(path: string): Promise<string> {
      const norm = path.replace(/\\/g, "/")
      const value = files.get(norm)
      if (value === undefined) {
        const err = new Error(`ENOENT: no such file: ${norm}`)
        throw err
      }
      return value
    },
    async writeFileAtomic(path: string, contents: string): Promise<void> {
      const norm = path.replace(/\\/g, "/")
      files.set(norm, contents)
      addParentDirs(norm)
      writtenPaths.push(norm)
    },
    async fileExists(path: string): Promise<boolean> {
      const norm = path.replace(/\\/g, "/")
      return files.has(norm) || dirs.has(norm)
    },
    async createDirectory(path: string): Promise<void> {
      const norm = path.replace(/\\/g, "/")
      dirs.add(norm)
      addParentDirs(`${norm}/placeholder`)
    },
    async listDirectory(path: string): Promise<FileNode[]> {
      const norm = path.replace(/\\/g, "/").replace(/\/+$/, "")
      const prefix = `${norm}/`
      const childNames = new Map<string, boolean>()
      for (const dir of dirs) {
        if (!dir.startsWith(prefix)) continue
        const rest = dir.slice(prefix.length)
        const first = rest.split("/")[0]
        if (first) childNames.set(first, true)
      }
      for (const file of files.keys()) {
        if (!file.startsWith(prefix)) continue
        const rest = file.slice(prefix.length)
        const parts = rest.split("/")
        if (parts.length === 1 && parts[0]) {
          childNames.set(parts[0], false)
        } else if (parts[0]) {
          childNames.set(parts[0], true)
        }
      }
      return [...childNames.entries()].map(([name, is_dir]) => ({
        name,
        path: `${norm}/${name}`,
        is_dir,
      }))
    },
  }

  return { files, dirs, writtenPaths, deps }
}

const PROJECT_PATH = "/workspace/demo-novel"
const FORMAL_CHAPTER_REL = "QM/chapters/chapter-001.md"
const FORMAL_CHAPTER_ABS = `${PROJECT_PATH}/${FORMAL_CHAPTER_REL}`
const STATUS_JSON_ABS = `${PROJECT_PATH}/.novel/status.json`
const INITIAL_STATUS_JSON = JSON.stringify({ chapter: 1, phase: "drafting" })
const FORMAL_PROSE = [
  "# 第一章 夜雨孤剑",
  "",
  "雨夜沉沉，少年站在旧宅门前沉默不语。",
  "远处的灯火微微摇曳，无人知晓暗流正在逼近。",
].join("\n")

describe("story-branch-sandbox (#132.1)", () => {
  it("isolates CoW branches strictly under .novel/branches/<id>/ without touching formal QM/ or status.json", async () => {
    const vfs = createVirtualFs({
      [FORMAL_CHAPTER_ABS]: FORMAL_PROSE,
      [STATUS_JSON_ABS]: INITIAL_STATUS_JSON,
    })

    const created = await createStoryBranch({
      projectPath: PROJECT_PATH,
      branchId: "route-a",
      name: "Route A - Ambush",
      sourceChapterPath: FORMAL_CHAPTER_REL,
      branchContent: `${FORMAL_PROSE}\n\n忽然黑影袭来，剑光爆发，少年一剑破局！`,
      now: "2026-12-30T10:00:00.000Z",
      deps: vfs.deps,
    })

    expect(created.meta.id).toBe("route-a")
    expect(created.meta.status).toBe("active")
    expect(created.meta.chapterNumber).toBe(1)
    expect(created.meta.baseSnapshotHash).toMatch(/^[a-f0-9]{64}$/)
    expect(created.metaPath).toBe(`${PROJECT_PATH}/.novel/branches/route-a/meta.json`)
    expect(created.contentPath).toBe(`${PROJECT_PATH}/.novel/branches/route-a/chapter.md`)

    expect(vfs.writtenPaths).toEqual([
      `${PROJECT_PATH}/.novel/branches/route-a/chapter.md`,
      `${PROJECT_PATH}/.novel/branches/route-a/meta.json`,
    ])
    expect(vfs.files.get(FORMAL_CHAPTER_ABS)).toBe(FORMAL_PROSE)
    expect(vfs.files.get(STATUS_JSON_ABS)).toBe(INITIAL_STATUS_JSON)

    const listed = await listStoryBranches(PROJECT_PATH, { deps: vfs.deps })
    expect(listed).toHaveLength(1)
    expect(listed[0]?.meta.id).toBe("route-a")
    expect(listed[0]?.content).toContain("一剑破局")
  })

  it("rejects path traversal, absolute paths, and .novel/ targets", async () => {
    const vfs = createVirtualFs({
      [FORMAL_CHAPTER_ABS]: FORMAL_PROSE,
      [STATUS_JSON_ABS]: INITIAL_STATUS_JSON,
    })

    const badIds = ["", "../escape", "a/b", "a\\b", ".hidden", "/root", "bad:id"]
    for (const badId of badIds) {
      await expect(
        createStoryBranch({
          projectPath: PROJECT_PATH,
          branchId: badId,
          name: "Bad",
          sourceChapterPath: FORMAL_CHAPTER_REL,
          deps: vfs.deps,
        }),
      ).rejects.toThrow(/Invalid story branch id/)
    }

    const badPaths = [
      "../secret.md",
      "/etc/passwd",
      "C:/Windows/win.ini",
      ".novel/status.json",
      ".novel/branches/route-a/meta.json",
    ]
    for (const badPath of badPaths) {
      await expect(
        createStoryBranch({
          projectPath: PROJECT_PATH,
          branchId: "safe-id",
          name: "Bad Source",
          sourceChapterPath: badPath,
          deps: vfs.deps,
        }),
      ).rejects.toThrow()
    }

    expect(vfs.writtenPaths).toHaveLength(0)
  })

  it("runs deterministic A/B PK comparison via pacing-blueprint and thrill-quantifier", async () => {
    const vfs = createVirtualFs({
      [FORMAL_CHAPTER_ABS]: FORMAL_PROSE,
    })

    const suppressedBranch = await createStoryBranch({
      projectPath: PROJECT_PATH,
      branchId: "route-flat",
      name: "Route Flat",
      sourceChapterPath: FORMAL_CHAPTER_REL,
      branchContent: "他沉默地走过长街，满心屈辱与无奈，只能继续隐忍等待明日。",
      pacingTelemetry: {
        tone: "suppress",
        hasActionFight: false,
        deltaDimensions: [],
      },
      now: "2026-12-30T10:00:00.000Z",
      deps: vfs.deps,
    })

    const climaxBranch = await createStoryBranch({
      projectPath: PROJECT_PATH,
      branchId: "route-climax",
      name: "Route Climax",
      sourceChapterPath: FORMAL_CHAPTER_REL,
      branchContent: [
        "刺客从屋檐袭击逼近，冷笑拔剑！",
        "“今天谁也别想离开！”",
        "少年逆转气息，临阵突破，一剑斩杀首领，终于破局获胜！",
      ].join("\n\n"),
      pacingTelemetry: {
        tone: "climax",
        hasActionFight: true,
        deltaDimensions: ["cultivation", "trump_card"],
      },
      now: "2026-12-30T10:01:00.000Z",
      deps: vfs.deps,
    })

    const blueprint = createEmptyPacingBlueprintStore("2026-12-30T10:00:00.000Z")
    blueprint.maxConsecutiveSuppression = 2
    blueprint.chapterTelemetry = {
      "1": { chapterNumber: 1, tone: "suppress", deltaDimensions: [] },
      "2": { chapterNumber: 2, tone: "suppress", deltaDimensions: [] },
    }
    suppressedBranch.meta.chapterNumber = 3
    climaxBranch.meta.chapterNumber = 3

    const first = compareStoryBranches(climaxBranch, suppressedBranch, { blueprint })
    const second = compareStoryBranches(climaxBranch, suppressedBranch, { blueprint })

    expect(first).toEqual(second)
    expect(first.winner).toBe("left")
    expect(first.left.thrillHitCount).toBeGreaterThan(first.right.thrillHitCount)
    expect(first.left.thrillMean).toBeGreaterThan(first.right.thrillMean)
    expect(first.left.compositeScore).toBeGreaterThan(first.right.compositeScore)
    expect(first.right.trippedFuseCount).toBeGreaterThan(0)
    expect(first.right.trippedFuseIds).toContain("FUSE-02")
    expect(first.right.trippedFuseIds).toContain("FUSE-03")
    expect(first.deltas.compositeScoreDelta).toBeGreaterThan(0)

    const tie = compareStoryBranches(climaxBranch, climaxBranch, { blueprint })
    expect(tie.winner).toBe("tie")
    expect(tie.deltas.compositeScoreDelta).toBe(0)
  })

  it("blocks promote without explicit confirmation and on CAS base snapshot mismatch with zero disk writes", async () => {
    const vfs = createVirtualFs({
      [FORMAL_CHAPTER_ABS]: FORMAL_PROSE,
      [STATUS_JSON_ABS]: INITIAL_STATUS_JSON,
    })
    const branchProse = `${FORMAL_PROSE}\n\n新的高潮段落。`

    const branch = await createStoryBranch({
      projectPath: PROJECT_PATH,
      branchId: "route-merge",
      name: "Route Merge",
      sourceChapterPath: FORMAL_CHAPTER_REL,
      branchContent: branchProse,
      deps: vfs.deps,
    })
    const writesAfterCreate = vfs.writtenPaths.length

    // 1. Preview Diff is strictly read-only
    const previewOk = await previewBranchPromoteDiff({
      projectPath: PROJECT_PATH,
      branchId: branch.meta.id,
      deps: vfs.deps,
    })
    expect(previewOk.casMatch).toBe(true)
    expect(previewOk.canPromote).toBe(true)
    expect(previewOk.addedLines).toBeGreaterThan(0)
    expect(vfs.writtenPaths.length).toBe(writesAfterCreate)

    // 2. Unconfirmed promote fails closed with zero writes
    const unconfirmed = await promoteStoryBranchWithCas({
      projectPath: PROJECT_PATH,
      branchId: branch.meta.id,
      confirmed: false,
      deps: vfs.deps,
    })
    expect(unconfirmed.ok).toBe(false)
    expect(unconfirmed.code).toBe("confirmation_required")
    expect(vfs.writtenPaths.length).toBe(writesAfterCreate)
    expect(vfs.files.get(FORMAL_CHAPTER_ABS)).toBe(FORMAL_PROSE)

    // 3. Concurrent edit on formal chapter triggers CAS mismatch & fail-closed zero writes
    const externallyEdited = `${FORMAL_PROSE}\n\n用户手动修改了主干。`
    vfs.files.set(FORMAL_CHAPTER_ABS, externallyEdited)

    const previewStale = await previewBranchPromoteDiff({
      projectPath: PROJECT_PATH,
      branchId: branch.meta.id,
      deps: vfs.deps,
    })
    expect(previewStale.casMatch).toBe(false)
    expect(previewStale.canPromote).toBe(false)

    const casBlocked = await promoteStoryBranchWithCas({
      projectPath: PROJECT_PATH,
      branchId: branch.meta.id,
      confirmed: true,
      deps: vfs.deps,
    })
    expect(casBlocked.ok).toBe(false)
    expect(casBlocked.code).toBe("cas_mismatch")
    expect(casBlocked.currentFormalHash).not.toBe(casBlocked.baseSnapshotHash)
    expect(vfs.writtenPaths.length).toBe(writesAfterCreate)
    expect(vfs.files.get(FORMAL_CHAPTER_ABS)).toBe(externallyEdited)
    expect(vfs.files.get(STATUS_JSON_ABS)).toBe(INITIAL_STATUS_JSON)
  })

  it("promotes cleanly when confirmed and CAS matches, and archives without physical deletion", async () => {
    const vfs = createVirtualFs({
      [FORMAL_CHAPTER_ABS]: FORMAL_PROSE,
      [STATUS_JSON_ABS]: INITIAL_STATUS_JSON,
    })
    const winnerProse = `${FORMAL_PROSE}\n\n合流胜出剧情。`

    const branchA = await createStoryBranch({
      projectPath: PROJECT_PATH,
      branchId: "route-win",
      name: "Route Win",
      sourceChapterPath: FORMAL_CHAPTER_REL,
      branchContent: winnerProse,
      deps: vfs.deps,
    })
    const branchB = await createStoryBranch({
      projectPath: PROJECT_PATH,
      branchId: "route-drop",
      name: "Route Drop",
      sourceChapterPath: FORMAL_CHAPTER_REL,
      branchContent: `${FORMAL_PROSE}\n\n弃用备选剧情。`,
      deps: vfs.deps,
    })

    const promoted = await promoteStoryBranchWithCas({
      projectPath: PROJECT_PATH,
      branchId: branchA.meta.id,
      confirmed: true,
      expectedBaseSnapshotHash: branchA.meta.baseSnapshotHash,
      now: "2026-12-30T11:00:00.000Z",
      deps: vfs.deps,
    })
    expect(promoted.ok).toBe(true)
    expect(promoted.code).toBe("promoted")
    expect(vfs.files.get(FORMAL_CHAPTER_ABS)).toBe(winnerProse)
    expect(vfs.files.get(STATUS_JSON_ABS)).toBe(INITIAL_STATUS_JSON)

    const archived = await archiveStoryBranch({
      projectPath: PROJECT_PATH,
      branchId: branchB.meta.id,
      reason: "Outscored in A/B PK",
      now: "2026-12-30T11:05:00.000Z",
      deps: vfs.deps,
    })
    expect(archived.meta.status).toBe("archived")
    expect(archived.meta.archiveReason).toBe("Outscored in A/B PK")
    // Archived branch files remain intact on disk (no hard delete)
    expect(vfs.files.has(branchB.metaPath)).toBe(true)
    expect(vfs.files.has(branchB.contentPath)).toBe(true)

    const activeOnly = await listStoryBranches(PROJECT_PATH, {
      includeArchived: false,
      deps: vfs.deps,
    })
    expect(activeOnly.map((b) => b.meta.id)).toEqual(["route-win"])

    const promoteArchived = await promoteStoryBranchWithCas({
      projectPath: PROJECT_PATH,
      branchId: branchB.meta.id,
      confirmed: true,
      deps: vfs.deps,
    })
    expect(promoteArchived.ok).toBe(false)
    expect(promoteArchived.code).toBe("archived_branch")

    // Re-promoting an already promoted branch must fail closed
    const promoteAgain = await promoteStoryBranchWithCas({
      projectPath: PROJECT_PATH,
      branchId: branchA.meta.id,
      confirmed: true,
      deps: vfs.deps,
    })
    expect(promoteAgain.ok).toBe(false)
    expect(promoteAgain.code).toBe("already_promoted")
  })

  it("rejects Windows reserved device names, illegal chars, trailing dots/spaces, dotfiles, and non-.md paths", async () => {
    const vfs = createVirtualFs({
      [FORMAL_CHAPTER_ABS]: "# 第一章\n\n正式章正文。",
    })

    for (const badId of ["CON", "nul", "COM1", "LPT9", "bad:id", "bad*id", "trail."]) {
      await expect(
        createStoryBranch({
          projectPath: PROJECT_PATH,
          branchId: badId,
          name: "Bad ID",
          sourceChapterPath: FORMAL_CHAPTER_REL,
          deps: vfs.deps,
        }),
      ).rejects.toThrow(/Invalid story branch id/i)
    }

    for (const badPath of [
      "QM/CON.md",
      "QM/NUL/ch01.md",
      "QM/COM2.md",
      "QM/ch<1>.md",
      "QM/ch01.md.",
      "QM/dir /ch01.md",
      ".git/config.md",
      ".qm-drafts/draft-1.md",
      ".claude/settings.md",
      "QM/.hidden.md",
      "QM/chapter-001.txt",
      "QM/chapter-001.json",
      "QM/overview.md",
      "QM/purpose.md",
      "QM/chapter-001.md",
      "wiki/entities/hero.md",
      "purpose.md",
    ]) {
      await expect(
        createStoryBranch({
          projectPath: PROJECT_PATH,
          branchId: "safe-branch-id",
          name: "Bad Path",
          sourceChapterPath: badPath,
          deps: vfs.deps,
        }),
      ).rejects.toThrow(/forbidden|extension/i)
    }
  })

  it("#209-2: allows QM/chapters/, wiki/chapters/, and chapters/ while rejecting non-chapter markdown targets and invalidating cache + syncing status on promote", async () => {
    const { clearPriorChapterInvariantCache } = await import("@/lib/mcp/mechanical-gate-helpers")
    const helperMod = await import("@/lib/mcp/mechanical-gate-helpers")
    const clearSpy = vi.spyOn(helperMod, "clearPriorChapterInvariantCache")
    expect(typeof clearPriorChapterInvariantCache).toBe("function")

    const syncPromotedStatus = vi.fn(async () => {})
    const vfs = createVirtualFs({
      [`${PROJECT_PATH}/QM/chapters/ch-001.md`]: FORMAL_PROSE,
      [`${PROJECT_PATH}/wiki/chapters/vol1/ch-002.md`]: FORMAL_PROSE,
      [`${PROJECT_PATH}/chapters/ch-003.md`]: FORMAL_PROSE,
      [`${PROJECT_PATH}/QM/overview.md`]: "# Overview",
    })
    const depsWithSync: StoryBranchFsDeps = {
      ...vfs.deps,
      syncPromotedStatus,
    }

    for (const rel of ["QM/chapters/ch-001.md", "wiki/chapters/vol1/ch-002.md", "chapters/ch-003.md"]) {
      const created = await createStoryBranch({
        projectPath: PROJECT_PATH,
        name: `Branch for ${rel}`,
        sourceChapterPath: rel,
        branchContent: `${FORMAL_PROSE}\n\n分支新增段落。`,
        deps: depsWithSync,
      })
      expect(created.meta.sourceChapterPath).toBe(rel)
    }

    await expect(
      createStoryBranch({
        projectPath: PROJECT_PATH,
        branchId: "bad-overview",
        name: "Attempt Overview Overwrite",
        sourceChapterPath: "QM/overview.md",
        deps: depsWithSync,
      }),
    ).rejects.toThrow(/QM\/chapters\/.*wiki\/chapters\/.*chapters\//)

    const targetBranch = await createStoryBranch({
      projectPath: PROJECT_PATH,
      branchId: "route-cache-sync",
      name: "Route Cache Sync",
      sourceChapterPath: "wiki/chapters/vol1/ch-002.md",
      chapterNumber: 2,
      branchContent: `${FORMAL_PROSE}\n\n合流后必须失效缓存并标记重摄取。`,
      deps: depsWithSync,
    })

    const promoted = await promoteStoryBranchWithCas({
      projectPath: PROJECT_PATH,
      branchId: targetBranch.meta.id,
      confirmed: true,
      deps: depsWithSync,
    })

    expect(promoted.ok).toBe(true)
    expect(promoted.chapterNumber).toBe(2)
    expect(promoted.needsReingest).toBe(true)
    expect(clearSpy).toHaveBeenCalledWith(PROJECT_PATH)
    expect(syncPromotedStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: PROJECT_PATH,
        formalChapterPath: `${PROJECT_PATH}/wiki/chapters/vol1/ch-002.md`,
        chapterNumber: 2,
        branchId: "route-cache-sync",
      }),
    )

    // 即使 syncPromotedStatus 失败也仅 warn 不回滚已落盘正文
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const failingSyncBranch = await createStoryBranch({
      projectPath: PROJECT_PATH,
      branchId: "route-sync-fail",
      name: "Route Sync Fail",
      sourceChapterPath: "chapters/ch-003.md",
      branchContent: `${FORMAL_PROSE}\n\n同步异常不阻断。`,
      deps: depsWithSync,
    })
    syncPromotedStatus.mockRejectedValueOnce(new Error("status write busy"))
    const promotedWithWarn = await promoteStoryBranchWithCas({
      projectPath: PROJECT_PATH,
      branchId: failingSyncBranch.meta.id,
      confirmed: true,
      deps: depsWithSync,
    })
    expect(promotedWithWarn.ok).toBe(true)
    expect(promotedWithWarn.needsReingest).toBe(true)
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
    clearSpy.mockRestore()
  })

  it("rethrows non-ENOENT directory errors in listStoryBranches while returning [] on ENOENT", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const vfs = createVirtualFs({
      [`${PROJECT_PATH}/.novel/branches/valid/meta.json`]: "{}",
    })
    try {
      await expect(
        listStoryBranches(PROJECT_PATH, {
          deps: {
            ...vfs.deps,
            fileExists: async () => true,
            listDirectory: async () => {
              throw new Error("EACCES: permission denied")
            },
          },
        }),
      ).rejects.toThrow(/EACCES/)

      const emptyOnEnoent = await listStoryBranches(PROJECT_PATH, {
        deps: {
          ...vfs.deps,
          fileExists: async () => true,
          listDirectory: async () => {
            throw new Error("ENOENT: no such file or directory")
          },
        },
      })
      expect(emptyOnEnoent).toEqual([])
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("logs console.warn and skips corrupted branch meta without crashing", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const vfs = createVirtualFs({
      [`${PROJECT_PATH}/.novel/branches/corrupt-one/meta.json`]: "{not-valid-json",
    })
    const items = await listStoryBranches(PROJECT_PATH, { deps: vfs.deps })
    expect(items).toEqual([])
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it("maintains zero network calls, zero MCP registration, and zero canon/** static imports", () => {
    const sandboxSrc = readFileSync(resolve(__dirname, "story-branch-sandbox.ts"), "utf8")
    const panelSrc = readFileSync(
      resolve(__dirname, "../../../components/novel/story-branch-panel.tsx"),
      "utf8",
    )
    for (const src of [sandboxSrc, panelSrc]) {
      expect(src).not.toMatch(/from\s+["'][^"']*\/canon\//)
      expect(src).not.toMatch(/canon-dual-write/)
      expect(src).not.toMatch(/\bfetch\s*\(/)
      expect(src).not.toMatch(/getHttpFetch/)
      expect(src).not.toMatch(/branch\.[a-z_]+/)
    }
  })
})
