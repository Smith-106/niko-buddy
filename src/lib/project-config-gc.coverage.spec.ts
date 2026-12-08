import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => {
  const map = new Map<string, unknown>()
  const state = { includeKeys: true }
  const baseStore = {
    get: vi.fn(async <T = unknown>(key: string) => (map.has(key) ? (map.get(key) as T) : undefined)),
    set: vi.fn(async (key: string, value: unknown) => {
      map.set(key, value)
    }),
    delete: vi.fn(async (key: string) => {
      map.delete(key)
    }),
    save: vi.fn(async () => {}),
  }
  const keysFn = vi.fn(async () => Array.from(map.keys()))
  return {
    map,
    state,
    baseStore,
    keysFn,
    getStore: vi.fn(async () => (state.includeKeys ? { ...baseStore, keys: keysFn } : { ...baseStore })),
    isTauri: vi.fn(() => true),
    pathIsDirectory: vi.fn(async () => false),
  }
})

vi.mock("@/lib/web-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/web-store")>()
  return {
    ...actual,
    getStore: mocks.getStore,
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
  SCHEDULED_IMPORT_KEY_PREFIX,
  pruneOrphanedProjectConfigs,
  purgeProjectConfig,
  scheduledImportKeysForPath,
} from "./project-config-gc"

describe("project-config-gc branch coverage", () => {
  beforeEach(() => {
    mocks.map.clear()
    mocks.state.includeKeys = true
    vi.clearAllMocks()
  })

  it("scheduledImportKeysForPath returns empty array for blank input", () => {
    expect(scheduledImportKeysForPath("")).toEqual([])
    expect(scheduledImportKeysForPath("   \t\n  ")).toEqual([])
  })

  it("purgeProjectConfig covers projectId, projectPaths empty entries, default-only, and untouched maps", async () => {
    const firstMapKey = PER_PROJECT_CONFIG_MAP_KEYS[0]
    await mocks.baseStore.set(firstMapKey, { default: { keep: true }, p1: { v: 1 }, p2: { v: 2 } })
    await mocks.baseStore.set(`${SCHEDULED_IMPORT_KEY_PREFIX}C:/proj-one`, { enabled: true })

    // 显式 projectId + 含空字符串的 projectPaths
    const res1 = await purgeProjectConfig({
      projectId: "p1",
      projectPaths: ["", "C:/proj-one"],
    })
    expect(res1.removedMapEntries).toBe(1)
    expect(res1.removedScheduledImportKeys).toContain(`${SCHEDULED_IMPORT_KEY_PREFIX}C:/proj-one`)
    expect(mocks.map.get(firstMapKey)).toEqual({ default: { keep: true }, p2: { v: 2 } })

    // 保留键 default 不触发 map 删除（ids.size === 0）
    const resDefault = await purgeProjectConfig({ projectId: "default", projectIds: ["", "default"] })
    expect(resDefault.removedMapEntries).toBe(0)
    expect(resDefault.removedScheduledImportKeys).toEqual([])

    // 存在 map 但不包含目标 id（changed === false）
    const setCallsBefore = mocks.baseStore.set.mock.calls.length
    const resMissing = await purgeProjectConfig({ projectId: "non-existent" })
    expect(resMissing.removedMapEntries).toBe(0)
    expect(mocks.baseStore.set.mock.calls.length).toBe(setCallsBefore)
  })

  it("pruneOrphanedProjectConfigs covers explicit activeIds/activePaths and stalePaths filtering", async () => {
    const firstMapKey = PER_PROJECT_CONFIG_MAP_KEYS[0]
    await mocks.baseStore.set(firstMapKey, { default: 1, keep: 2, orphan: 3 })
    await mocks.baseStore.set(`${SCHEDULED_IMPORT_KEY_PREFIX}C:/keep`, { ok: true })
    await mocks.baseStore.set(`${SCHEDULED_IMPORT_KEY_PREFIX}C:/stale`, { ok: true })

    const res = await pruneOrphanedProjectConfigs({
      activeIds: ["", "keep"],
      activePaths: ["", "   ", "C:/keep"],
      stalePaths: ["   ", "C:/keep", "C:/stale"],
      knownStoreKeys: ["unrelated-key", `${SCHEDULED_IMPORT_KEY_PREFIX}C:/keep`],
    })
    expect(res.removedMapEntries).toBe(1)
    expect(res.removedScheduledImportKeys).toContain(`${SCHEDULED_IMPORT_KEY_PREFIX}C:/stale`)
    expect(mocks.map.has(`${SCHEDULED_IMPORT_KEY_PREFIX}C:/keep`)).toBe(true)
    expect(mocks.map.get(firstMapKey)).toEqual({ default: 1, keep: 2 })
  })

  it("pruneOrphanedProjectConfigs skips blank registry/recent/lastProject entries and works without store.keys()", async () => {
    mocks.state.includeKeys = false
    const firstMapKey = PER_PROJECT_CONFIG_MAP_KEYS[0]
    await mocks.baseStore.set(firstMapKey, { default: { only: true } })
    await mocks.baseStore.set("projectRegistry", {
      blankEntry: { id: "", path: "   ", name: "Blank", lastOpened: 0 },
    })
    await mocks.baseStore.set(RECENT_PROJECTS_KEY, [
      { id: "", path: "   ", name: "BlankRecent" },
    ])
    await mocks.baseStore.set(LAST_PROJECT_KEY, {
      id: "last-only",
      path: "   ",
      name: "BlankPathLast",
    })

    const setCallsBefore = mocks.baseStore.set.mock.calls.length
    const res = await pruneOrphanedProjectConfigs()
    expect(res.removedMapEntries).toBe(0)
    expect(res.removedScheduledImportKeys).toEqual([])
    expect(mocks.baseStore.set.mock.calls.length).toBe(setCallsBefore)
  })
})
