import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { FileNode } from "@/types/wiki"

const mocks = vi.hoisted(() => ({
  storeState: {
    project: null as { id: string; name: string; path: string } | null,
    scheduledImportConfig: { enabled: false, folderPath: "", intervalMinutes: 15 },
  },
  stopScheduledImport: vi.fn(async () => {}),
  saveScheduledImportConfig: vi.fn(async () => {}),
  releaseProjectOwnership: vi.fn(async () => {}),
  claimProjectOwnership: vi.fn<
    (path: string) => Promise<{
      ok: boolean
      conflict?: boolean
      occupant?: { app: string; startedAt: number }
    }>
  >(async () => ({ ok: true })),
  ensureProjectId: vi.fn(async () => "proj-generated"),
  upsertProjectInfo: vi.fn(async () => {}),
  hydrateProjectOnOpen: vi.fn(async () => {}),
  listDirectory: vi.fn(async (): Promise<FileNode[]> => []),
  isTauri: vi.fn(() => true),
  hasGetState: true,
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: {
    get getState() {
      return mocks.hasGetState ? () => mocks.storeState : undefined
    },
  },
}))

vi.mock("@/lib/scheduled-import", () => ({
  stopScheduledImport: mocks.stopScheduledImport,
}))

vi.mock("@/lib/project-store", () => ({
  saveScheduledImportConfig: mocks.saveScheduledImportConfig,
}))

vi.mock("@/lib/project-owner", () => ({
  releaseProjectOwnership: mocks.releaseProjectOwnership,
  claimProjectOwnership: mocks.claimProjectOwnership,
}))

vi.mock("@/lib/project-identity", () => ({
  ensureProjectId: mocks.ensureProjectId,
  upsertProjectInfo: mocks.upsertProjectInfo,
}))

vi.mock("@/lib/composition-root", () => ({
  hydrateProjectOnOpen: mocks.hydrateProjectOnOpen,
}))

vi.mock("@/commands/fs", () => ({
  listDirectory: mocks.listDirectory,
}))

vi.mock("@/lib/platform", () => ({
  isTauri: mocks.isTauri,
}))

import {
  activateProjectLifecycle,
  refreshAdoptedProjectFileTree,
} from "./project-activation"
import { logger } from "@/lib/utils"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.storeState.project = null
  mocks.hasGetState = true
  mocks.claimProjectOwnership.mockResolvedValue({ ok: true })
  mocks.ensureProjectId.mockResolvedValue("proj-generated")
  mocks.listDirectory.mockResolvedValue([])
  mocks.isTauri.mockReturnValue(true)
})

describe("project-activation", () => {
  it("keeps zero static value imports of stores, composition-root, mcp, or commands", () => {
    const source = readFileSync(resolve(__dirname, "project-activation.ts"), "utf8")
    const staticImports = source
      .split(/\r?\n/)
      .filter((line) => /^\s*import\s+(?!type\b)/.test(line))
    expect(staticImports).toEqual([
      'import { arePathsEqual, normalizePath } from "@/lib/path-utils"',
      'import { logger, toErrorMessage } from "@/lib/utils"',
    ])
  })

  it("rejects empty paths using custom error message", async () => {
    await expect(
      activateProjectLifecycle({
        path: "   ",
        mode: "open",
        emptyPathError: "op=project-activate 需要非空项目路径",
      }),
    ).rejects.toThrow("op=project-activate 需要非空项目路径")
    expect(mocks.claimProjectOwnership).not.toHaveBeenCalled()
  })

  it("releases previous project when switching paths and hydrates via ensured id", async () => {
    mocks.storeState.project = {
      id: "old-id",
      name: "Old",
      path: "/novels/old",
    }

    const result = await activateProjectLifecycle({
      path: "C:\\Novels\\NewBook\\",
      mode: "create",
    })

    const claimOrder = mocks.claimProjectOwnership.mock.invocationCallOrder[0]!
    const stopOrder = mocks.stopScheduledImport.mock.invocationCallOrder[0]!
    const hydrateOrder = mocks.hydrateProjectOnOpen.mock.invocationCallOrder[0]!
    const releaseOrder = mocks.releaseProjectOwnership.mock.invocationCallOrder[0]!
    expect(claimOrder).toBeLessThan(stopOrder)
    expect(stopOrder).toBeLessThan(hydrateOrder)
    expect(hydrateOrder).toBeLessThan(releaseOrder)
    expect(mocks.stopScheduledImport).toHaveBeenCalledTimes(1)
    expect(mocks.saveScheduledImportConfig).toHaveBeenCalledWith(
      "/novels/old",
      mocks.storeState.scheduledImportConfig,
    )
    expect(mocks.releaseProjectOwnership).toHaveBeenCalledWith("/novels/old")
    expect(mocks.claimProjectOwnership).toHaveBeenCalledWith("C:/Novels/NewBook/")
    expect(mocks.ensureProjectId).toHaveBeenCalledWith("C:/Novels/NewBook/")
    expect(mocks.upsertProjectInfo).toHaveBeenCalledWith(
      "proj-generated",
      "C:/Novels/NewBook/",
      "NewBook",
    )
    expect(mocks.hydrateProjectOnOpen).toHaveBeenCalledWith(
      { id: "proj-generated", name: "NewBook", path: "C:/Novels/NewBook/" },
      { fromCreate: true },
    )
    expect(result).toEqual({
      projectPath: "C:/Novels/NewBook/",
      projectId: "proj-generated",
      name: "NewBook",
      mode: "create",
    })
  })

  it("skips releasing when same Windows project path differs only by case or slashes", async () => {
    mocks.storeState.project = {
      id: "same-id",
      name: "Same",
      path: "C:\\Novels\\Demo",
    }

    const result = await activateProjectLifecycle({
      path: "c:/novels/demo",
      id: "same-id",
      name: "Same",
      mode: "switch",
    })

    expect(mocks.stopScheduledImport).not.toHaveBeenCalled()
    expect(mocks.releaseProjectOwnership).not.toHaveBeenCalled()
    expect(mocks.ensureProjectId).not.toHaveBeenCalled()
    expect(mocks.hydrateProjectOnOpen).toHaveBeenCalledWith(
      { id: "same-id", name: "Same", path: "c:/novels/demo" },
      undefined,
    )
    expect(result.projectId).toBe("same-id")
  })

  it("throws formatted conflict message when ownership claim is blocked", async () => {
    mocks.claimProjectOwnership.mockResolvedValueOnce({
      ok: false,
      conflict: true,
      occupant: { app: "Desktop-2", startedAt: 1_700_000_000_000 },
    })

    await expect(
      activateProjectLifecycle({
        path: "/novels/locked",
        id: "p1",
        name: "Locked",
        mode: "open",
        ownershipConflictVerb: "覆盖激活",
      }),
    ).rejects.toThrow(/Desktop-2.*已拒绝覆盖激活/)
    expect(mocks.hydrateProjectOnOpen).not.toHaveBeenCalled()
  })

  it("refreshAdoptedProjectFileTree updates setFileTree only when mounted and root matches ref and store", async () => {
    const sampleTree: FileNode[] = [{ name: "ch1.md", path: "/novels/demo/ch1.md", is_dir: false }]
    mocks.listDirectory.mockResolvedValue(sampleTree)
    mocks.storeState.project = { id: "p1", name: "Demo", path: "C:\\Novels\\Demo" }
    const setFileTree = vi.fn()

    await expect(
      refreshAdoptedProjectFileTree({
        targetRoot: "  c:/novels/demo  ",
        getActiveProjectPath: () => "c:/novels/demo",
        isMounted: () => true,
        setFileTree,
      }),
    ).resolves.toBe(true)
    expect(setFileTree).toHaveBeenCalledWith(sampleTree)

    // Unmounted guard
    setFileTree.mockClear()
    await expect(
      refreshAdoptedProjectFileTree({
        targetRoot: "c:/novels/demo",
        getActiveProjectPath: () => "c:/novels/demo",
        isMounted: () => false,
        setFileTree,
      }),
    ).resolves.toBe(false)
    expect(setFileTree).not.toHaveBeenCalled()

    // Active project ref drift guard
    await expect(
      refreshAdoptedProjectFileTree({
        targetRoot: "c:/novels/demo",
        getActiveProjectPath: () => "c:/novels/other",
        isMounted: () => true,
        setFileTree,
      }),
    ).resolves.toBe(false)

    // Store switched guard
    mocks.storeState.project = { id: "p2", name: "Other", path: "c:/novels/other" }
    await expect(
      refreshAdoptedProjectFileTree({
        targetRoot: "c:/novels/demo",
        getActiveProjectPath: () => "c:/novels/demo",
        isMounted: () => true,
        setFileTree,
      }),
    ).resolves.toBe(false)

    // Non-desktop & listDirectory failure guard
    mocks.isTauri.mockReturnValue(false)
    await expect(
      refreshAdoptedProjectFileTree({
        targetRoot: "c:/novels/demo",
        getActiveProjectPath: () => "c:/novels/demo",
        isMounted: () => true,
        setFileTree,
      }),
    ).resolves.toBe(false)

    mocks.isTauri.mockReturnValue(true)
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    mocks.listDirectory.mockRejectedValueOnce(new Error("boom"))
    try {
      await expect(
        refreshAdoptedProjectFileTree({
          targetRoot: "c:/novels/demo",
          getActiveProjectPath: () => "c:/novels/demo",
          isMounted: () => true,
          setFileTree,
        }),
      ).resolves.toBe(false)
      expect(warnSpy).toHaveBeenCalledWith(
        "project-activation",
        "采纳后刷新项目文件树失败（非致命降级）",
        expect.objectContaining({ error: "boom", targetRoot: "c:/novels/demo" }),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("keeps old project lock and stops nothing when target claim conflicts or hydration fails", async () => {
    mocks.storeState.project = {
      id: "old-id",
      name: "Old",
      path: "/novels/old",
    }
    mocks.claimProjectOwnership.mockResolvedValueOnce({
      ok: false,
      conflict: true,
      occupant: { app: "OtherApp", startedAt: 1_700_000_000_000 },
    })

    await expect(
      activateProjectLifecycle({
        path: "/novels/blocked",
        id: "b1",
        name: "Blocked",
        mode: "switch",
      }),
    ).rejects.toThrow(/OtherApp/)
    expect(mocks.stopScheduledImport).not.toHaveBeenCalled()
    expect(mocks.releaseProjectOwnership).not.toHaveBeenCalled()

    mocks.claimProjectOwnership.mockResolvedValueOnce({ ok: true })
    mocks.hydrateProjectOnOpen.mockRejectedValueOnce(new Error("hydrate exploded"))
    await expect(
      activateProjectLifecycle({
        path: "/novels/broken",
        id: "b2",
        name: "Broken",
        mode: "open",
      }),
    ).rejects.toThrow("hydrate exploded")
    expect(mocks.releaseProjectOwnership).toHaveBeenCalledTimes(1)
    expect(mocks.releaseProjectOwnership).toHaveBeenCalledWith("/novels/broken")
  })

  it("keeps active project ownership intact when reopening the same project fails hydration", async () => {
    mocks.storeState.project = {
      id: "same-id",
      name: "Same",
      path: "C:/Novels/Same",
    }
    mocks.hydrateProjectOnOpen.mockRejectedValueOnce(new Error("same-project hydrate failed"))

    await expect(
      activateProjectLifecycle({
        path: "c:\\novels\\same\\",
        id: "same-id",
        name: "Same",
        mode: "open",
      }),
    ).rejects.toThrow("same-project hydrate failed")

    expect(mocks.stopScheduledImport).not.toHaveBeenCalled()
    expect(mocks.releaseProjectOwnership).not.toHaveBeenCalled()
  })

  it("re-checks isMounted after dynamic store import and logs non-fatal catch errors", async () => {
    const sampleTree: FileNode[] = [{ name: "ch1.md", path: "/novels/demo/ch1.md", is_dir: false }]
    mocks.listDirectory.mockResolvedValue(sampleTree)
    mocks.storeState.project = { id: "p1", name: "Demo", path: "/novels/demo" }
    const setFileTree = vi.fn()

    let checks = 0
    await expect(
      refreshAdoptedProjectFileTree({
        targetRoot: "/novels/demo",
        getActiveProjectPath: () => "/novels/demo",
        // 第 1 次（listDirectory 后）返回 true，第 2 次（await import store 后）模拟已卸载
        isMounted: () => {
          checks += 1
          return checks === 1
        },
        setFileTree,
      }),
    ).resolves.toBe(false)
    expect(setFileTree).not.toHaveBeenCalled()

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      mocks.upsertProjectInfo.mockRejectedValueOnce(new Error("upsert warn"))
      await activateProjectLifecycle({
        path: "/novels/warn-test",
        mode: "open",
      })
      expect(warnSpy).toHaveBeenCalledWith(
        "project-activation",
        "登记最近项目信息失败，按非致命降级继续激活",
        expect.objectContaining({ error: "upsert warn", projectPath: "/novels/warn-test" }),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })
})
