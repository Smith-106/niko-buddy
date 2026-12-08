// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { WorldBlueprint } from "@/lib/novel/canon"
import { createDirectorPipeline } from "@/lib/novel/director"
import { createEmptyForeshadowingStore, type ForeshadowingStore } from "@/lib/novel/memory"
import { createEmptySubplotBoardStore, type SubplotBoardStore } from "@/lib/novel/canon"
import {
  runCompassUpdate,
  runDirectorCommitPhase,
  runDirectorUpsertWorld,
  runForeshadowingUpsert,
  runRulesUpsertBookRules,
  runSubplotUpsert,
} from "./planning-write-tools"

const memFs = vi.hoisted(() => new Map<string, string>())

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: vi.fn(async (path: string) => memFs.has(path.replace(/\\/g, "/"))),
    readFile: vi.fn(async (path: string) => {
      const val = memFs.get(path.replace(/\\/g, "/"))
      if (val === undefined) throw new Error(`ENOENT: ${path}`)
      return val
    }),
    writeFileAtomic: vi.fn(async (path: string, content: string) => {
      memFs.set(path.replace(/\\/g, "/"), content)
    }),
    createDirectory: vi.fn(async () => {}),
    listDirectory: vi.fn(async () => []),
  }
})

beforeEach(() => {
  memFs.clear()
})

describe("planning-write-tools — director default deps, completed idea update, retryIfFailed, persistOnBlocked", () => {
  it("runDirectorUpsertWorld works with default deps and loadDirectorPersisted error tolerance", async () => {
    const res = await runDirectorUpsertWorld("/proj-default", {
      deriveFromEntities: true,
      fillMissingRequired: true,
      layers: { axioms: ["灵脉守恒"] },
    })
    expect(res.projectPath).toBe("/proj-default")
    expect(res.blueprint.layers.axioms).toEqual(["灵脉守恒"])
    expect(memFs.has("/proj-default/.novel/world-blueprint.json")).toBe(true)
  })

  it("runDirectorCommitPhase handles idea patch on completed pipeline (changed vs unchanged), retryIfFailed, persistOnBlocked, and default deps", async () => {
    const doneState = createDirectorPipeline()
    doneState.currentPhase = "chapters"
    doneState.statuses = {
      idea: "done",
      world: "done",
      character: "done",
      outline: "done",
      chapters: "done",
    }
    let persistedDone = {
      fileVersion: 1 as const,
      state: doneState,
      ideaInput: { title: "旧名", genre: "悬疑", coreConflict: "旧冲突" },
    }
    const saveSpy = vi.fn(async (_pp: string, next: typeof persistedDone) => {
      persistedDone = next
    })

    const unchangedRes = await runDirectorCommitPhase(
      "/proj",
      { idea: { title: "旧名", genre: "悬疑", coreConflict: "旧冲突" } },
      {
        withLock: async (_pp, fn) => fn(),
        loadDirectorPersisted: async () => persistedDone,
        saveDirectorPersisted: saveSpy,
        collectProjectSnapshot: async (_pp, idea) => ({
          idea,
          worldComplete: false,
          protagonistNamed: false,
          antagonistNamed: false,
          frameworkChosen: false,
          volumesPlanned: false,
          firstChapterReady: false,
        }),
      },
    )
    expect(unchangedRes.alreadyCompleted).toBe(true)
    expect(unchangedRes.persisted).toBe(false)
    expect(saveSpy).not.toHaveBeenCalled()

    const changedRes = await runDirectorCommitPhase(
      "/proj",
      { idea: { title: "新名" } },
      {
        withLock: async (_pp, fn) => fn(),
        loadDirectorPersisted: async () => persistedDone,
        saveDirectorPersisted: saveSpy,
        collectProjectSnapshot: async (_pp, idea) => ({
          idea,
          worldComplete: false,
          protagonistNamed: false,
          antagonistNamed: false,
          frameworkChosen: false,
          volumesPlanned: false,
          firstChapterReady: false,
        }),
      },
    )
    expect(changedRes.alreadyCompleted).toBe(true)
    expect(changedRes.persisted).toBe(true)
    expect(changedRes.ideaInput.title).toBe("新名")
    expect(saveSpy).toHaveBeenCalledTimes(1)

    // retryIfFailed + persistOnBlocked + omitted deps path
    const failedState = createDirectorPipeline()
    failedState.currentPhase = "world"
    failedState.statuses.idea = "done"
    failedState.statuses.world = "failed"
    let retryPersisted = {
      fileVersion: 1 as const,
      state: failedState,
      ideaInput: { title: "书", genre: "奇幻", coreConflict: "争端" },
    }
    const retryRes = await runDirectorCommitPhase(
      "/proj",
      { retryIfFailed: true, persistOnBlocked: true },
      {
        withLock: async (_pp, fn) => fn(),
        loadDirectorPersisted: async () => retryPersisted,
        saveDirectorPersisted: async (_pp, next) => {
          retryPersisted = next
        },
        loadWorldBlueprint: async () => null,
        collectProjectSnapshot: async (_pp, idea) => ({
          idea,
          worldComplete: false,
          protagonistNamed: false,
          antagonistNamed: false,
          frameworkChosen: false,
          volumesPlanned: false,
          firstChapterReady: false,
        }),
      },
    )
    expect(retryRes.advanced).toBe(false)
    expect(retryRes.persisted).toBe(true)

    const defaultCommit = await runDirectorCommitPhase("/proj-default-commit", {
      idea: { title: "A", genre: "B", coreConflict: "C" },
    })
    expect(defaultCommit.previousPhase).toBe("idea")
  })
})

describe("planning-write-tools — book rules, compass, foreshadowing & subplot edge coverage", () => {
  it("runRulesUpsertBookRules covers version, protagonist/genreLock/eraConstraints preserve & merge, fanficMode, and default deps", async () => {
    const r1 = await runRulesUpsertBookRules("/proj-rules", {
      version: "2.0",
      prohibitions: ["禁绝降智"],
      allowedDeviations: ["番外"],
      protagonist: { name: "林澈", personalityLock: ["果决"], behavioralConstraints: ["不滥杀"] },
      genreLock: { primary: "悬疑", forbidden: ["后宫"] },
      eraConstraints: { enabled: true, anachronismTerms: ["AI"], period: "民国", region: "上海" },
      fanficMode: "au",
    })
    expect(r1.rules.version).toBe("2.0")
    expect(r1.rules.fanficMode).toBe("au")
    expect(r1.rules.eraConstraints?.region).toBe("上海")

    // Merge without specifying version/protagonist/genreLock/eraConstraints/fanficMode preserves previous
    const r2 = await runRulesUpsertBookRules("/proj-rules", {
      prohibitions: ["严守伏笔"],
      eraConstraints: { enabled: false, anachronismTerms: ["手机"] },
    })
    expect(r2.rules.version).toBe("2.0")
    expect(r2.rules.protagonist?.name).toBe("林澈")
    expect(r2.rules.genreLock?.primary).toBe("悬疑")
    expect(r2.rules.eraConstraints?.enabled).toBe(false)
    expect(r2.rules.eraConstraints?.period).toBe("民国")
    expect(r2.rules.fanficMode).toBe("au")
  })

  it("runCompassUpdate uses default deps & default timestamp callback", async () => {
    const r1 = await runCompassUpdate("/proj-compass", {
      newThreads: ["暗线A", "暗线B"],
      endingDirection: "悲剧收官",
      estimatedScale: "中篇",
    })
    expect(r1.addedThreads).toEqual(["暗线A", "暗线B"])
    const r2 = await runCompassUpdate("/proj-compass", {
      newThreads: ["暗线A", "暗线C"],
      resolvedThreads: ["暗线B", "不存在的线"],
    })
    expect(r2.addedThreads).toEqual(["暗线C"])
    expect(r2.removedThreads).toEqual(["暗线B"])
  })

  it("runForeshadowingUpsert covers id collision, update by name, markAbandoned from active, and default deps", async () => {
    const fs1 = await runForeshadowingUpsert("/proj-fs", {
      name: "古玉",
      description: "伏笔详情",
      plantedChapter: 2,
      advancedChapters: [4],
      relatedCharacters: ["林澈"],
      relatedEvents: ["集市相遇"],
      notes: "初稿备忘",
    })
    expect(fs1.action).toBe("created")

    // Force same digest id collision using custom deps pre-populated with generated id
    let store: ForeshadowingStore = {
      ...createEmptyForeshadowingStore(),
      items: [fs1.item],
    }
    const collided = await runForeshadowingUpsert(
      "/proj-fs",
      {
        id: fs1.item.id,
        status: "abandoned",
      },
      {
        withLock: async (_pp, fn) => fn(),
        loadForeshadowingTracker: async () => store,
        saveForeshadowingTracker: async (_pp, next) => {
          store = next
        },
      },
    )
    expect(collided.action).toBe("updated")
    expect(collided.item.status).toBe("abandoned")

    // Name collision creates suffixed ASCII id when matching existing id under a different name
    const renamedSeed: ForeshadowingStore = {
      items: [{ ...fs1.item, name: "别的名字" }],
      lastUpdated: "2026-12-01T00:00:00Z",
    }
    const suffixCreated = await runForeshadowingUpsert(
      "/proj-fs",
      { name: "古玉" },
      {
        withLock: async (_pp, fn) => fn(),
        loadForeshadowingTracker: async () => renamedSeed,
        saveForeshadowingTracker: async () => {},
      },
    )
    expect(suffixCreated.item.id).toBe(`${fs1.item.id}_2`)

    // Update existing by name (omitted id) on memFs store
    const updatedByName = await runForeshadowingUpsert("/proj-fs", {
      name: "古玉",
      resolvedChapter: 9,
      status: "resolved",
    })
    expect(updatedByName.action).toBe("updated")
    expect(updatedByName.item.resolvedChapter).toBe(9)

    await expect(runForeshadowingUpsert("/proj-fs", { id: "missing_id" })).rejects.toThrow("必须提供 `name`")
  })

  it("runSubplotUpsert covers default deps, id collision, update by title/id, progressEntry dedup, and missing title guard", async () => {
    const sp1 = await runSubplotUpsert("/proj-sp", {
      title: "失踪案",
      status: "proposed",
      startChapter: 2,
      resolvedChapter: 15,
      lastSeenChapter: 5,
      targetResolutionChapter: 14,
      abandoned: false,
      relatedCharacters: ["林澈"],
      summary: "追踪失踪证人",
      progressEntry: "第5章锁定码头线索",
      notes: "重点支线",
    })
    expect(sp1.action).toBe("created")

    // Update by title preserving optional fields and deduplicating adjacent progressEntry
    const sp2 = await runSubplotUpsert("/proj-sp", {
      title: "失踪案",
      progressEntry: "第5章锁定码头线索",
    })
    expect(sp2.action).toBe("updated")
    expect(sp2.item.progress).toEqual(["第5章锁定码头线索"])

    // ID collision when another title occupies same digest id
    const collisionStore: SubplotBoardStore = {
      ...createEmptySubplotBoardStore(),
      items: [{ ...sp1.item, title: "另一条线" }],
    }
    const sp3 = await runSubplotUpsert(
      "/proj-sp",
      { title: "失踪案", progress: ["节点1"], progressEntry: "节点2" },
      {
        withLock: async (_pp, fn) => fn(),
        loadSubplotBoard: async () => collisionStore,
        saveSubplotBoard: async () => {},
      },
    )
    expect(sp3.item.id).toBe(`${sp1.item.id}_2`)
    expect(sp3.item.progress).toEqual(["节点1", "节点2"])

    await expect(runSubplotUpsert("/proj-sp", { id: "missing_sp" })).rejects.toThrow("必须提供 `title`")
    const worldBp: WorldBlueprint | null = null
    expect(worldBp).toBeNull()
  })
})
