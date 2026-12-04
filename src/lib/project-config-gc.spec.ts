import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => {
  const map = new Map<string, unknown>()
  return {
    map,
    store: {
      get: vi.fn(async <T = unknown>(key: string) => (map.has(key) ? (map.get(key) as T) : undefined)),
      set: vi.fn(async (key: string, value: unknown) => {
        map.set(key, value)
      }),
      delete: vi.fn(async (key: string) => {
        map.delete(key)
      }),
      keys: vi.fn(async () => Array.from(map.keys())),
      save: vi.fn(async () => {}),
    },
    isTauri: vi.fn(),
    pathIsDirectory: vi.fn(),
  }
})

vi.mock("@/lib/web-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/web-store")>()
  return {
    ...actual,
    getStore: async () => mocks.store,
  }
})

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: mocks.isTauri,
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    pathIsDirectory: mocks.pathIsDirectory,
  }
})

import {
  LAST_PROJECT_KEY,
  PER_PROJECT_CONFIG_MAP_KEYS,
  RECENT_PROJECTS_KEY,
  cleanupStaleProjectsAndConfigs,
  pruneOrphanedProjectConfigs,
  purgeProjectConfig,
  scheduledImportKeysForPath,
} from "./project-config-gc"

describe("project-config-gc", () => {
  beforeEach(() => {
    mocks.map.clear()
    vi.clearAllMocks()
    mocks.isTauri.mockReturnValue(true)
  })

  it("purges scheduledImportConfig variants and all 7 per-project config maps while preserving default", async () => {
    await mocks.store.set("projectRegistry", {
      p1: { id: "p1", path: "C:\\proj-one\\", name: "P1", lastOpened: 1 },
      p2: { id: "p2", path: "C:/proj-two", name: "P2", lastOpened: 2 },
    })
    await mocks.store.set("scheduledImportConfig:C:/proj-one", { enabled: true })
    await mocks.store.set("scheduledImportConfig:C:/proj-two", { enabled: true })

    for (const mapKey of PER_PROJECT_CONFIG_MAP_KEYS) {
      await mocks.store.set(mapKey, {
        default: { keep: true },
        p1: { target: true },
        p2: { other: true },
      })
    }

    // Also pass only projectPath so purgeProjectConfig resolves p1 from registry
    const res = await purgeProjectConfig({ projectPath: "C:/proj-one" })

    expect(res.removedMapEntries).toBe(PER_PROJECT_CONFIG_MAP_KEYS.length)
    expect(res.removedScheduledImportKeys).toEqual(["scheduledImportConfig:C:/proj-one"])
    expect(await mocks.store.get("scheduledImportConfig:C:/proj-one")).toBeUndefined()
    expect(await mocks.store.get("scheduledImportConfig:C:/proj-two")).toEqual({ enabled: true })

    for (const mapKey of PER_PROJECT_CONFIG_MAP_KEYS) {
      expect(await mocks.store.get(mapKey)).toEqual({
        default: { keep: true },
        p2: { other: true },
      })
    }
  })

  it("never deletes reserved 'default' key even when explicitly requested", async () => {
    await mocks.store.set("projectOutputLanguages", { default: "zh", p1: "en" })
    const res = await purgeProjectConfig({ projectId: "default", projectIds: ["default", "p1"] })
    expect(res.removedMapEntries).toBe(1)
    expect(await mocks.store.get("projectOutputLanguages")).toEqual({ default: "zh" })
  })

  it("prunes orphaned map entries and scheduledImportConfig keys via active sets and knownStoreKeys", async () => {
    await mocks.store.set("projectRegistry", {
      activeId: { id: "activeId", path: "C:/active", name: "A", lastOpened: 10 },
    })
    await mocks.store.set(RECENT_PROJECTS_KEY, [
      { id: "recentId", name: "R", path: "C:/recent" },
    ])
    await mocks.store.set(LAST_PROJECT_KEY, { id: "lastId", name: "L", path: "C:/last" })
    await mocks.store.set("scheduledImportConfig:C:/active", { enabled: true })
    await mocks.store.set("scheduledImportConfig:C:/orphan", { enabled: true })
    await mocks.store.set("scheduledImportConfig:C:/stale-arg", { enabled: true })

    await mocks.store.set("projectOutputLanguages", {
      default: "zh",
      activeId: "en",
      recentId: "zh",
      lastId: "en",
      ghostId: "ja",
    })
    await mocks.store.set("projectRerankConfigs", {
      default: { enabled: false },
      orphanId: { enabled: true },
    })

    const gc = await pruneOrphanedProjectConfigs({
      stalePaths: ["C:\\stale-arg\\"],
      knownStoreKeys: [...mocks.map.keys()],
    })

    expect(gc.removedMapEntries).toBe(2)
    expect(gc.removedScheduledImportKeys.sort()).toEqual([
      "scheduledImportConfig:C:/orphan",
      "scheduledImportConfig:C:/stale-arg",
    ])
    expect(await mocks.store.get("scheduledImportConfig:C:/active")).toEqual({ enabled: true })
    expect(await mocks.store.get("projectOutputLanguages")).toEqual({
      default: "zh",
      activeId: "en",
      recentId: "zh",
      lastId: "en",
    })
    expect(await mocks.store.get("projectRerankConfigs")).toEqual({
      default: { enabled: false },
    })
  })

  it("cleanupStaleProjectsAndConfigs prunes missing registry entries and their orphaned configs", async () => {
    await mocks.store.set("projectRegistry", {
      alive: { id: "alive", path: "C:/alive", name: "Alive", lastOpened: 10 },
      dead: { id: "dead", path: "C:/dead", name: "Dead", lastOpened: 5 },
    })
    await mocks.store.set("scheduledImportConfig:C:/dead", { enabled: true })
    await mocks.store.set("scheduledImportConfig:C:/alive", { enabled: true })
    await mocks.store.set("sourceWatchConfig", {
      default: { enabled: false },
      alive: { enabled: true },
      dead: { enabled: true },
    })

    const result = await cleanupStaleProjectsAndConfigs(async (p) => p === "C:/alive")
    expect(result.removedProjects.map((e) => e.id)).toEqual(["dead"])
    expect(result.gc.removedMapEntries).toBe(1)
    expect(result.gc.removedScheduledImportKeys).toEqual(["scheduledImportConfig:C:/dead"])
    expect(await mocks.store.get("sourceWatchConfig")).toEqual({
      default: { enabled: false },
      alive: { enabled: true },
    })
  })

  it("generates unique scheduledImportConfig key variants for Windows/POSIX paths", () => {
    expect(scheduledImportKeysForPath("C:\\a\\b\\")).toEqual([
      "scheduledImportConfig:C:\\a\\b\\",
      "scheduledImportConfig:C:/a/b/",
      "scheduledImportConfig:C:/a/b",
    ])
  })

  it("可通过 store.keys() 在不传 knownStoreKeys 时清理失效 scheduledImportConfig 键", async () => {
    await mocks.store.set("projectRegistry", {
      alive: { id: "alive", path: "C:/alive/book", name: "Alive", lastOpened: 10 },
    })
    await mocks.store.set("scheduledImportConfig:C:/alive/book", { enabled: true })
    await mocks.store.set("scheduledImportConfig:C:/dead/book", { enabled: true })

    await cleanupStaleProjectsAndConfigs(async (p) => p === "C:/alive/book")

    expect(mocks.store.keys).toHaveBeenCalled()
    expect(mocks.map.has("scheduledImportConfig:C:/alive/book")).toBe(true)
    expect(mocks.map.has("scheduledImportConfig:C:/dead/book")).toBe(false)
  })
})
