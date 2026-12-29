// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"

const mockFs = vi.hoisted(() => {
  const files = new Map<string, string>()
  return {
    files,
    readFile: vi.fn(async (p: string) => {
      const val = files.get(p)
      if (val === undefined) {
        throw new Error(`ENOENT: no such file or directory, open '${p}'`)
      }
      return val
    }),
    writeFileAtomic: vi.fn(async (p: string, content: string) => {
      files.set(p, content)
    }),
    createDirectory: vi.fn(async () => undefined),
  }
})

vi.mock("@/commands/fs", () => ({
  readFile: mockFs.readFile,
  writeFileAtomic: mockFs.writeFileAtomic,
  createDirectory: mockFs.createDirectory,
}))

import * as novelLocks from "../novel-locks"
import {
  createEmptyWorldTopologyStore,
  findShortestTravelPath,
  loadWorldTopology,
  parseWorldTopologyRaw,
  resolveLocationId,
  saveWorldTopology,
  shortestTravelHours,
  upsertWorldTopology,
  worldTopologyFilePath,
  worldTopologyLockKey,
  type WorldTopologyStore,
} from "./world-topology"

const PROJECT = "/tmp/book-topo"

describe("world-topology", () => {
  beforeEach(() => {
    mockFs.files.clear()
    vi.clearAllMocks()
  })

  it("returns empty default store when file does not exist (ENOENT)", async () => {
    const store = await loadWorldTopology(PROJECT)
    expect(store).toEqual({
      schemaVersion: 1,
      locations: [],
      routes: [],
      injuryDebuffs: [],
      updatedAt: "",
    })
  })

  it("fails closed on empty/whitespace files, malformed schema, corrupt JSON, and non-ENOENT IO errors without overwriting", async () => {
    mockFs.files.set(worldTopologyFilePath(PROJECT), "   \n")
    await expect(loadWorldTopology(PROJECT)).rejects.toThrow(/file is empty/)
    expect(() => parseWorldTopologyRaw("")).toThrow(/file is empty/)

    expect(() =>
      parseWorldTopologyRaw(JSON.stringify({ schemaVersion: 99, locations: [], routes: [], injuryDebuffs: [] })),
    ).toThrow(/schemaVersion/)
    expect(() =>
      parseWorldTopologyRaw(JSON.stringify({ schemaVersion: 1, locations: [], routes: "bad", injuryDebuffs: [] })),
    ).toThrow(/routes/)

    mockFs.files.set(worldTopologyFilePath(PROJECT), "{ bad json")
    await expect(loadWorldTopology(PROJECT)).rejects.toThrow(/Corrupt/)
    await expect(
      upsertWorldTopology(PROJECT, { locations: [{ id: "a", name: "青云峰" }] }),
    ).rejects.toThrow(/Corrupt/)
    expect(mockFs.writeFileAtomic).not.toHaveBeenCalled()

    mockFs.readFile.mockRejectedValueOnce(new Error("EACCES: permission denied"))
    await expect(loadWorldTopology(PROJECT)).rejects.toThrow(/Failed to read/)
  })

  it("atomically upserts and merges locations, routes, and injuryDebuffs", async () => {
    const first = await upsertWorldTopology(
      PROJECT,
      {
        locations: [
          { id: "loc-peak", name: "青云峰", aliases: ["Qingyun Peak"], region: "北境" },
          { id: "loc-valley", name: "黑风谷", aliases: ["Heifeng Valley"] },
        ],
        routes: [
          { from: "loc-peak", to: "loc-valley", travelHours: 6, mode: "foot", bidirectional: true },
        ],
        injuryDebuffs: [
          {
            id: "inj-1",
            character: "周守业",
            condition: "左臂重伤",
            startChapter: 60,
            minRecoveryHours: 72,
            minRecoveryChapters: 3,
            movementMultiplier: 1.5,
            combatPenalty: 0.6,
          },
        ],
      },
      { now: "2026-12-29T00:00:00Z" },
    )

    expect(first.locations).toHaveLength(2)
    expect(first.routes).toHaveLength(1)
    expect(first.injuryDebuffs).toHaveLength(1)

    const merged = await upsertWorldTopology(
      PROJECT,
      {
        locations: [
          { id: "loc-peak", name: "青云峰", aliases: ["云顶"], tags: ["sect"] },
          { id: "loc-city", name: "落霞城" },
        ],
        routes: [
          { from: "loc-peak", to: "loc-valley", travelHours: 5, mode: "foot", bidirectional: true },
          { from: "loc-valley", to: "loc-city", travelHours: 8, mode: "horse" },
        ],
        injuryDebuffs: [
          {
            id: "inj-1",
            character: "周守业",
            condition: "左臂重伤",
            startChapter: 60,
            minRecoveryHours: 72,
            resolvedChapter: 64,
          },
        ],
      },
      { merge: true, now: "2026-12-29T01:00:00Z" },
    )

    expect(merged.locations).toHaveLength(3)
    const peak = merged.locations.find((l) => l.id === "loc-peak")
    expect(peak?.aliases).toEqual(["Qingyun Peak", "云顶"])
    expect(merged.routes).toHaveLength(2)
    expect(merged.routes.find((r) => r.from === "loc-peak")?.travelHours).toBe(5)
    expect(merged.injuryDebuffs[0].resolvedChapter).toBe(64)

    const loaded = await loadWorldTopology(PROJECT)
    expect(loaded).toEqual(merged)
  })
})

describe("world-topology shortestTravelHours", () => {
  it("computes shortest travel hours via Dijkstra with directed/bidirectional edges, aliases, multiplier, and mode filter", () => {
    const topology: WorldTopologyStore = {
      ...createEmptyWorldTopologyStore("2026-12-29T00:00:00Z"),
      locations: [
        { id: "A", name: "青云峰", aliases: ["Qingyun", "主峰"] },
        { id: "B", name: "山腰驿站", aliases: ["Waystation"] },
        { id: "C", name: "黑风谷", aliases: ["DarkValley"] },
        { id: "D", name: "幽冥渊" },
      ],
      routes: [
        { from: "A", to: "B", travelHours: 3, mode: "foot", bidirectional: true },
        { from: "B", to: "C", travelHours: 4, mode: "horse", bidirectional: false },
        { from: "A", to: "C", travelHours: 12, mode: "foot", bidirectional: false },
        { from: "A", to: "C", travelHours: 1.5, mode: "flight", bidirectional: false },
      ],
    }

    // 大小写无关别名解析
    expect(resolveLocationId(topology, "qingyun")).toBe("A")
    expect(resolveLocationId(topology, "darkvalley")).toBe("C")

    // 同地点返回 0
    expect(shortestTravelHours(topology, "主峰", "QINGYUN")).toBe(0)

    // 允许全部方式时走 flight (1.5h)
    expect(shortestTravelHours(topology, "qingyun", "darkvalley")).toBe(1.5)

    // 仅允许陆路时走 A -> B -> C (3 + 4 = 7h)，优于直连 12h
    const landPath = findShortestTravelPath(topology, "qingyun", "darkvalley", {
      allowedModes: ["foot", "horse"],
    })
    expect(landPath.reachable).toBe(true)
    expect(landPath.hours).toBe(7)
    expect(landPath.path).toEqual(["A", "B", "C"])

    // 伤势倍率 2x 放大通行耗时
    expect(
      shortestTravelHours(topology, "A", "C", {
        allowedModes: ["foot", "horse"],
        movementMultiplier: 2,
      }),
    ).toBe(14)

    // 有向边反向不可达（B -> C 非双向）
    expect(shortestTravelHours(topology, "C", "A")).toBeNull()
    expect(shortestTravelHours(topology, "A", "D")).toBeNull()
  })

  it("Issue #151 P2: namespaces project lock key as world-topology:<normalizedRoot>", async () => {
    const lockSpy = vi.spyOn(novelLocks, "withProjectLock")
    try {
      expect(worldTopologyLockKey("E:\\Books\\Demo\\")).toBe("world-topology:E:/Books/Demo")

      await upsertWorldTopology("E:\\Books\\Demo\\", {
        locations: [{ id: "loc-1", name: "青云峰" }],
      })
      expect(lockSpy).toHaveBeenCalledWith("world-topology:E:/Books/Demo", expect.any(Function))

      lockSpy.mockClear()
      await saveWorldTopology("E:\\Books\\Demo\\", createEmptyWorldTopologyStore("2026-12-29T00:00:00Z"))
      expect(lockSpy).toHaveBeenCalledWith("world-topology:E:/Books/Demo", expect.any(Function))
    } finally {
      lockSpy.mockRestore()
    }
  })
})
