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
        throw new Error(`ENOENT: no such file '${p}'`)
      }
      return val
    }),
    writeFileAtomic: vi.fn(async (p: string, content: string) => {
      files.set(p, content)
    }),
    createDirectory: vi.fn(async () => undefined),
    listDirectory: vi.fn(async () => []),
  }
})

vi.mock("@/commands/fs", () => ({
  readFile: mockFs.readFile,
  writeFileAtomic: mockFs.writeFileAtomic,
  createDirectory: mockFs.createDirectory,
  listDirectory: mockFs.listDirectory,
}))

vi.mock("@/lib/novel/planning", async () => {
  const [drift, topo, guard] = await Promise.all([
    import("../novel/planning/outline-drift"),
    import("../novel/planning/world-topology"),
    import("../novel/planning/spatiotemporal-guard"),
  ])
  return {
    ...drift,
    ...topo,
    ...guard,
  }
})

import {
  handleAuditOutlineDrift,
  handleGateCheckSpatiotemporal,
  handlePlanningReanchorOutline,
  handleWorldUpsertTopology,
} from "./phase4-drift-handlers"

const PROJECT = "/tmp/phase4-drift-book"

describe("phase4-drift-handlers", () => {
  beforeEach(() => {
    mockFs.files.clear()
    vi.clearAllMocks()
  })

  it("handleAuditOutlineDrift returns ok report with zeroLlm=true", async () => {
    const res = await handleAuditOutlineDrift({ driftThresholdChapters: 3 }, PROJECT)
    expect(res.ok).toBe(true)
    expect(res.projectPath).toBe(PROJECT)
    expect(res.zeroLlm).toBe(true)
    expect(res.severity).toBe("aligned")
  })

  it("handlePlanningReanchorOutline defaults to dryRun=true and validates overrides", async () => {
    const preview = await handlePlanningReanchorOutline({}, PROJECT)
    expect(preview.ok).toBe(true)
    expect(preview.dryRun).toBe(true)
    expect(preview.applied).toBe(false)
    expect(mockFs.writeFileAtomic).not.toHaveBeenCalled()

    await expect(
      handlePlanningReanchorOutline(
        { customMilestoneOverrides: [{ milestoneId: "", targetChapter: 0 }] },
        PROJECT,
      ),
    ).rejects.toThrow(/customMilestoneOverrides/)
  })

  it("handleWorldUpsertTopology persists topology and rejects empty payloads", async () => {
    await expect(handleWorldUpsertTopology({}, PROJECT)).rejects.toThrow(/至少须提供/)

    const res = await handleWorldUpsertTopology(
      {
        locations: [
          { id: "peak", name: "青云峰" },
          { id: "valley", name: "黑风谷" },
        ],
        routes: [{ from: "peak", to: "valley", travelHours: 8, bidirectional: true }],
      },
      PROJECT,
    )
    expect(res.ok).toBe(true)
    expect(res.merge).toBe(true)
    expect(mockFs.writeFileAtomic).toHaveBeenCalledTimes(1)
  })

  it("handleGateCheckSpatiotemporal reads saved topology and catches impossible teleport", async () => {
    await handleWorldUpsertTopology(
      {
        locations: [
          { id: "peak", name: "青云峰" },
          { id: "valley", name: "黑风谷" },
        ],
        routes: [{ from: "peak", to: "valley", travelHours: 10, bidirectional: true }],
      },
      PROJECT,
    )

    const res = await handleGateCheckSpatiotemporal(
      {
        chapterNumber: 12,
        content: "辰初，林渊在青云峰点卯。\n巳初，林渊已站在黑风谷大殿前。",
        previousCharacterLocations: { 林渊: "青云峰" },
      },
      PROJECT,
    )

    expect(res.ok).toBe(true)
    expect(res.passed).toBe(false)
    expect(Array.isArray(res.issues)).toBe(true)
    expect((res.issues as Array<{ code: string }>).some((i) => i.code === "impossible_teleport")).toBe(true)
  })
})
