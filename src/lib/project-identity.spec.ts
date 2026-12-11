import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getStore: vi.fn(),
  storeGet: vi.fn(),
  storeSet: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  createDirectory: vi.fn(),
  pathIsDirectory: vi.fn(),
  isTauri: vi.fn(),
}))

vi.mock("@/lib/web-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/web-store")>()
  return {
    ...actual,
      getStore: mocks.getStore,
    
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: mocks.readFile,
      writeFile: mocks.writeFile,
      createDirectory: mocks.createDirectory,
      pathIsDirectory: mocks.pathIsDirectory,

  }
})

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
      isTauri: mocks.isTauri,
    
  }
})

import {
  ensureProjectId,
  getProjectIdByPath,
  getProjectPathById,
  loadRegistry,
  pruneStaleProjects,
  removeProjectFromRegistry,
  upsertProjectInfo,
} from "./project-identity"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getStore.mockResolvedValue({ get: mocks.storeGet, set: mocks.storeSet })
})

describe("ensureProjectId", () => {
  it("returns a web-stable id outside tauri", async () => {
    mocks.isTauri.mockReturnValue(false)
    await expect(ensureProjectId("C:\\我的项目")).resolves.toBe("web-C______")
  })

  it("reads an existing identity file in tauri", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.readFile.mockResolvedValue(JSON.stringify({ id: "existing-id", createdAt: 1 }))
    await expect(ensureProjectId("/P")).resolves.toBe("existing-id")
  })

  it("creates a new identity when the file is missing or corrupt", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.readFile.mockRejectedValue(new Error("enoent"))
    mocks.createDirectory.mockResolvedValue(undefined)
    const uuid = "12345678-1234-1234-1234-123456789abc"
    vi.spyOn(crypto, "randomUUID").mockReturnValue(uuid)
    await expect(ensureProjectId("/P")).resolves.toBe(uuid)
    expect(mocks.createDirectory).toHaveBeenCalledWith("/P/.niko-buddy")
    expect(mocks.writeFile).toHaveBeenCalledWith(
      "/P/.niko-buddy/project.json",
      expect.stringContaining('"id": "12345678-1234-1234-1234-123456789abc"'),
    )
    const mkdirOrder = mocks.createDirectory.mock.invocationCallOrder[0]
    const writeOrder = mocks.writeFile.mock.invocationCallOrder[0]
    expect(mkdirOrder).toBeLessThan(writeOrder)
  })

  it("logs a warning when writing the identity file fails but still returns the id", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.readFile.mockRejectedValue(new Error("missing"))
    mocks.writeFile.mockRejectedValue(new Error("readonly"))
    vi.spyOn(crypto, "randomUUID").mockReturnValue("abc-1" as ReturnType<typeof crypto.randomUUID>)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    await expect(ensureProjectId("/P")).resolves.toBe("abc-1")
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("failed to write identity file"), expect.any(Error))
    warn.mockRestore()
  })

  it("creates a new identity when Rust read_file returns File does not exist", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.readFile.mockRejectedValue(new Error("File does not exist: '/P/.niko-buddy/project.json'"))
    mocks.createDirectory.mockResolvedValue(undefined)
    mocks.writeFile.mockResolvedValue(undefined)
    vi.spyOn(crypto, "randomUUID").mockReturnValue("uuid-rust-enoent" as ReturnType<typeof crypto.randomUUID>)
    await expect(ensureProjectId("/P")).resolves.toBe("uuid-rust-enoent")
    expect(mocks.writeFile).toHaveBeenCalledWith(
      "/P/.niko-buddy/project.json",
      expect.stringContaining('"id": "uuid-rust-enoent"'),
    )
  })

  it("creates a new identity when the file contains a non-string id", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.readFile.mockResolvedValue(JSON.stringify({ id: 42, createdAt: 1 }))
    vi.spyOn(crypto, "randomUUID").mockReturnValue("uuid-2" as ReturnType<typeof crypto.randomUUID>)
    await expect(ensureProjectId("/P")).resolves.toBe("uuid-2")
  })
})

describe("loadRegistry", () => {
  it("returns the stored registry", async () => {
    mocks.storeGet.mockResolvedValue({ a: { id: "a", path: "/A", name: "A", lastOpened: 1 } })
    await expect(loadRegistry()).resolves.toEqual({ a: { id: "a", path: "/A", name: "A", lastOpened: 1 } })
  })

  it("returns an empty registry when nothing is stored", async () => {
    mocks.storeGet.mockResolvedValue(undefined)
    await expect(loadRegistry()).resolves.toEqual({})
  })

  it("returns an empty registry when the store fails", async () => {
    mocks.getStore.mockRejectedValue(new Error("store down"))
    await expect(loadRegistry()).resolves.toEqual({})
  })
})

describe("upsertProjectInfo", () => {
  it("upserts an entry with normalized path and current timestamp", async () => {
    const now = 12345
    vi.spyOn(Date, "now").mockReturnValue(now)
    mocks.storeGet.mockResolvedValue({})
    await upsertProjectInfo("p1", "C:\\proj\\", "My Project")
    expect(mocks.storeSet).toHaveBeenCalledWith("projectRegistry", {
      p1: { id: "p1", path: "C:/proj/", name: "My Project", lastOpened: now },
    })
  })

  it("deduplicates stale IDs pointing at the same canonical project path", async () => {
    const now = 99999
    vi.spyOn(Date, "now").mockReturnValue(now)
    mocks.storeGet.mockResolvedValue({
      oldId: { id: "oldId", path: "C:\\proj", name: "Old", lastOpened: 1 },
      otherId: { id: "otherId", path: "C:/other", name: "Other", lastOpened: 2 },
    })
    await upsertProjectInfo("newId", "C:/proj/", "New Name")
    expect(mocks.storeSet).toHaveBeenCalledWith("projectRegistry", {
      otherId: { id: "otherId", path: "C:/other", name: "Other", lastOpened: 2 },
      newId: { id: "newId", path: "C:/proj/", name: "New Name", lastOpened: now },
    })
  })
})

describe("registry removal & stale pruning", () => {
  it("removes entries by id or canonical path without modifying store on miss", async () => {
    mocks.storeGet.mockResolvedValue({
      p1: { id: "p1", path: "C:/proj/", name: "P1", lastOpened: 1 },
      p2: { id: "p2", path: "C:/keep", name: "P2", lastOpened: 2 },
    })
    const removedByPath = await removeProjectFromRegistry({ path: "C:\\proj" })
    expect(removedByPath.map((e) => e.id)).toEqual(["p1"])
    expect(mocks.storeSet).toHaveBeenCalledWith("projectRegistry", {
      p2: { id: "p2", path: "C:/keep", name: "P2", lastOpened: 2 },
    })

    mocks.storeSet.mockClear()
    const missed = await removeProjectFromRegistry("ghost-id")
    expect(missed).toEqual([])
    expect(mocks.storeSet).not.toHaveBeenCalled()
  })

  it("prunes stale missing directories and duplicate canonical-path entries", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.storeGet.mockResolvedValue({
      gone: { id: "gone", path: "C:/missing", name: "Gone", lastOpened: 10 },
      dupOld: { id: "dupOld", path: "C:\\alive\\", name: "DupOld", lastOpened: 5 },
      dupNew: { id: "dupNew", path: "C:/alive", name: "DupNew", lastOpened: 20 },
    })
    const removed = await pruneStaleProjects(async (p) => p !== "C:/missing")
    expect(removed.map((e) => e.id).sort()).toEqual(["dupOld", "gone"])
    expect(mocks.storeSet).toHaveBeenCalledWith("projectRegistry", {
      dupNew: { id: "dupNew", path: "C:/alive", name: "DupNew", lastOpened: 20 },
    })
  })

  it("returns [] outside Tauri when no custom existsCheck is provided", async () => {
    mocks.isTauri.mockReturnValue(false)
    await expect(pruneStaleProjects()).resolves.toEqual([])
    expect(mocks.storeGet).not.toHaveBeenCalled()
  })
})

describe("lookups", () => {
  it("finds a path by id and id by path", async () => {
    mocks.storeGet.mockResolvedValue({
      a: { id: "a", path: "/Alpha", name: "A", lastOpened: 1 },
      b: { id: "b", path: "C:/Beta", name: "B", lastOpened: 2 },
    })
    await expect(getProjectPathById("b")).resolves.toBe("C:/Beta")
    await expect(getProjectPathById("ghost")).resolves.toBeNull()
    await expect(getProjectIdByPath("C:\\Beta")).resolves.toBe("b")
    await expect(getProjectIdByPath("/nope")).resolves.toBeNull()
  })

  it("DEF-010: ensureProjectId fails closed on non-ENOENT read errors and upsertProjectInfo refuses overwrite on store failure", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.readFile.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    await expect(ensureProjectId("/P")).rejects.toThrow("EACCES")
    expect(mocks.writeFile).not.toHaveBeenCalled()

    mocks.storeGet.mockRejectedValueOnce(new Error("store IO failure"))
    await expect(upsertProjectInfo("p1", "/P", "P")).rejects.toThrow("store IO failure")
    expect(mocks.storeSet).not.toHaveBeenCalled()
  })
})
