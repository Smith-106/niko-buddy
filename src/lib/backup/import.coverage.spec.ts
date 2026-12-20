// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  dialogOpen: vi.fn(),
  listen: vi.fn(),
  loadRegistry: vi.fn(),
  upsertProjectInfo: vi.fn(),
  refreshProjectState: vi.fn(),
  getProject: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }))
vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, pickOpen: mocks.dialogOpen }
})
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }))
vi.mock("@/lib/project-identity", () => ({
  loadRegistry: mocks.loadRegistry,
  upsertProjectInfo: mocks.upsertProjectInfo,
}))
vi.mock("@/lib/project-refresh", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-refresh")>()
  return { ...actual, refreshProjectState: mocks.refreshProjectState }
})
vi.mock("@/lib/novel/host-port", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/host-port")>()
  return {
    ...actual,
    getOptionalWikiState: () => ({ project: mocks.getProject() }),
  }
})

import { importBackup } from "./import"

describe("importBackup coverage branches", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mocks.getProject.mockReturnValue(null)
    mocks.dialogOpen.mockResolvedValue("/tmp/backup.zip")
    mocks.loadRegistry.mockResolvedValue({})
    mocks.listen.mockResolvedValue(() => {})
  })

  it("coerces invalid array appState and mixed non-string localStorageData while protecting salt keys", async () => {
    localStorage.setItem("niko-buddy-old", "remove-me")
    localStorage.setItem("niko_buddy_install_salt_v2", "keep-salt")
    localStorage.setItem("unrelated-key", "keep-other")

    mocks.invoke.mockResolvedValueOnce({
      success: true,
      appState: ["bad-array"],
      localStorageData: {
        "niko-buddy-theme": "dark",
        "niko_buddy_install_salt_v2": "attacker-override",
        badNumeric: 123,
      },
      projects: [
        { id: "p1", name: "NewName", path: "/proj/one", success: true },
        { id: "p2", name: "FailedProj", path: "/proj/two", success: false },
      ],
      warnings: [],
      error: null,
    })
    mocks.loadRegistry.mockResolvedValueOnce({ p1: { id: "p1", name: "ExistingName", path: "/proj/one" } })
    mocks.getProject.mockReturnValueOnce({ id: "p1", name: "ExistingName", path: "/proj/one" })

    const res = await importBackup("selective")
    expect(res.success).toBe(true)
    expect(res.appState).toBeNull()
    expect(res.localStorageData).toEqual({
      "niko-buddy-theme": "dark",
      "niko_buddy_install_salt_v2": "attacker-override",
    })
    expect(localStorage.getItem("niko-buddy-old")).toBeNull()
    expect(localStorage.getItem("niko-buddy-theme")).toBe("dark")
    expect(localStorage.getItem("niko_buddy_install_salt_v2")).toBe("keep-salt")
    expect(mocks.upsertProjectInfo).toHaveBeenCalledWith("p1", "/proj/one", "ExistingName")
    expect(mocks.refreshProjectState).toHaveBeenCalledWith("/proj/one")
  })

  it("coerces array localStorageData to null while preserving valid object appState", async () => {
    mocks.invoke.mockResolvedValueOnce({
      success: true,
      appState: { version: 2 },
      localStorageData: ["not-a-record"],
      projects: [],
      warnings: [],
      error: null,
    })
    const res = await importBackup("full")
    expect(res.appState).toEqual({ version: 2 })
    expect(res.localStorageData).toBeNull()
  })

  it("handles null appState with failed import and non-matching current project", async () => {
    mocks.invoke.mockResolvedValueOnce({
      success: false,
      appState: "primitive-invalid",
      localStorageData: null,
      projects: [],
      warnings: [],
      error: "boom",
    })
    const failed = await importBackup("full")
    expect(failed.success).toBe(false)
    expect(failed.appState).toBeNull()

    mocks.invoke.mockResolvedValueOnce({
      success: true,
      appState: null,
      localStorageData: null,
      projects: [{ id: "p3", name: "Other", path: "/proj/other", success: true }],
      warnings: [],
      error: null,
    })
    mocks.getProject.mockReturnValueOnce({ id: "p9", name: "Cur", path: "/proj/current" })
    await importBackup("selective")
    expect(mocks.refreshProjectState).not.toHaveBeenCalled()
  })
})
