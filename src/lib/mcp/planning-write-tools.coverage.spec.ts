// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { BookRules } from "@/lib/novel/canon"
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
  })

  it("W28: 补齐 loadWorldBlueprint 降级、book-rules replace/merge 全组合、伏笔与支线可选字段更新分支", async () => {
    // 1. runDirectorCommitPhase: loadWorldBlueprint 抛错时降级返回 null
    const st = createDirectorPipeline()
    const commitFallback = await runDirectorCommitPhase(
      "/proj-bp-fail",
      { idea: { title: "书名", genre: "悬疑", coreConflict: "冲突" } },
      {
        withLock: async (_pp, fn) => fn(),
        loadDirectorPersisted: async () => ({
          fileVersion: 1,
          state: st,
          ideaInput: { title: "书名", genre: "悬疑", coreConflict: "冲突" },
        }),
        saveDirectorPersisted: async () => {},
        loadWorldBlueprint: async () => {
          throw new Error("bp corrupt")
        },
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
    expect(commitFallback.projectPath).toBe("/proj-bp-fail")

    // 2. runRulesUpsertBookRules: base.version 缺失时回退 "1.0"
    let savedRules: BookRules | null = null
    const versionFallback = await runRulesUpsertBookRules(
      "/proj-rules-v",
      { prohibitions: ["规则1"] },
      {
        withLock: async (_pp, fn) => fn(),
        loadBookRules: async () => ({ prohibitions: [], allowedDeviations: [] }) as unknown as BookRules,
        saveBookRules: async (_pp, rules) => {
          savedRules = rules
        },
      },
    )
    expect(versionFallback.rules.version).toBe("1.0")
    expect(savedRules).not.toBeNull()

    // 3. runRulesUpsertBookRules: replace 模式覆盖并省略子数组/period/region
    const replaced = await runRulesUpsertBookRules("/proj-rules-w28", {
      mode: "replace",
      prohibitions: ["禁项A"],
      allowedDeviations: ["允许A"],
      protagonist: { name: "沈砚" },
      genreLock: { primary: "科幻" },
      eraConstraints: { enabled: true },
    })
    expect(replaced.mode).toBe("replace")
    expect(replaced.rules.prohibitions).toEqual(["禁项A"])
    expect(replaced.rules.allowedDeviations).toEqual(["允许A"])
    expect(replaced.rules.protagonist).toEqual({
      name: "沈砚",
      personalityLock: [],
      behavioralConstraints: [],
    })
    expect(replaced.rules.genreLock).toEqual({ primary: "科幻", forbidden: [] })
    expect(replaced.rules.eraConstraints).toEqual({ enabled: true, anachronismTerms: [] })

    // 4. runRulesUpsertBookRules: merge 模式合并既有子数组
    const seeded = await runRulesUpsertBookRules("/proj-rules-w28", {
      mode: "replace",
      prohibitions: ["禁项A"],
      protagonist: { name: "沈砚", personalityLock: ["冷静"], behavioralConstraints: ["守信"] },
      genreLock: { primary: "科幻", forbidden: ["修仙"] },
      eraConstraints: { enabled: true, anachronismTerms: ["马车"], region: "北平" },
    })
    expect(seeded.rules.eraConstraints?.region).toBe("北平")

    const mergedArrays = await runRulesUpsertBookRules("/proj-rules-w28", {
      mode: "merge",
      protagonist: { name: "沈砚", personalityLock: ["冷静", "敏锐"], behavioralConstraints: ["不背叛"] },
      genreLock: { primary: "科幻", forbidden: ["系统流"] },
      eraConstraints: { enabled: true, anachronismTerms: ["飞剑"] },
    })
    expect(mergedArrays.rules.protagonist?.personalityLock).toEqual(["冷静", "敏锐"])
    expect(mergedArrays.rules.protagonist?.behavioralConstraints).toEqual(["守信", "不背叛"])
    expect(mergedArrays.rules.genreLock?.forbidden).toEqual(["修仙", "系统流"])
    expect(mergedArrays.rules.eraConstraints?.anachronismTerms).toEqual(["马车", "飞剑"])
    expect(mergedArrays.rules.eraConstraints?.region).toBe("北平")

    // 5. runRulesUpsertBookRules: merge 模式省略子数组（继承 prev）与省略 eraConstraints（无 period 有 region）
    const mergedPreserve = await runRulesUpsertBookRules("/proj-rules-w28", {
      mode: "merge",
      protagonist: { name: "沈砚" },
      genreLock: { primary: "科幻" },
    })
    expect(mergedPreserve.rules.protagonist?.personalityLock).toEqual(["冷静", "敏锐"])
    expect(mergedPreserve.rules.genreLock?.forbidden).toEqual(["修仙", "系统流"])
    expect(mergedPreserve.rules.eraConstraints?.period).toBeUndefined()
    expect(mergedPreserve.rules.eraConstraints?.region).toBe("北平")

    const mergedEraNoTerms = await runRulesUpsertBookRules("/proj-rules-w28", {
      mode: "merge",
      eraConstraints: { enabled: false },
    })
    expect(mergedEraNoTerms.rules.eraConstraints?.anachronismTerms).toEqual(["马车", "飞剑"])

    // 5b. merge 模式保留完整 eraConstraints（含 period/region/severity/exemptContexts）及同人/配对字段
    const mergedFullBase = await runRulesUpsertBookRules(
      "/proj-rules-full-merge",
      { mode: "merge", prohibitions: ["禁项X"] },
      {
        withLock: async (_pp, fn) => fn(),
        loadBookRules: async () =>
          ({
            version: "1.0",
            prohibitions: [],
            allowedDeviations: [],
            eraConstraints: {
              enabled: true,
              anachronismTerms: ["手机"],
              period: "大唐",
              region: "长安",
              severity: "error",
              exemptContexts: ["梦境"],
            },
            fanficMode: true,
            canonLockNames: ["李白"],
            auDeviations: ["架空"],
            oocMarkers: ["口癖"],
            pairing: ["甲", "乙"],
          }) as unknown as BookRules,
        saveBookRules: async () => {},
      },
    )
    expect(mergedFullBase.rules.eraConstraints?.severity).toBe("error")
    expect(mergedFullBase.rules.pairing).toEqual(["甲", "乙"])

    const mergedNullPairing = await runRulesUpsertBookRules(
      "/proj-rules-null-pair",
      { mode: "merge", prohibitions: ["禁项Y"] },
      {
        withLock: async (_pp, fn) => fn(),
        loadBookRules: async () =>
          ({
            version: "1.0",
            prohibitions: [],
            allowedDeviations: [],
            pairing: null,
          }) as unknown as BookRules,
        saveBookRules: async () => {},
      },
    )
    expect(mergedNullPairing.rules.pairing).toBeUndefined()

    // 6. runForeshadowingUpsert: 新建带 resolvedChapter + 更新省略 status
    const fsCreated = await runForeshadowingUpsert("/proj-fs-w28", {
      name: "断剑",
      status: "resolved",
      plantedChapter: 1,
      resolvedChapter: 6,
    })
    expect(fsCreated.item.resolvedChapter).toBe(6)
    const fsUpdated = await runForeshadowingUpsert("/proj-fs-w28", {
      id: fsCreated.item.id,
      notes: "补充备注",
    })
    expect(fsUpdated.item.status).toBe("resolved")
    expect(fsUpdated.item.notes).toBe("补充备注")

    // 7. runSubplotUpsert: 无可选章号字段的更新 + 显式覆盖 progress/targetResolutionChapter/abandoned
    const spMinimal = await runSubplotUpsert("/proj-sp-w28", {
      title: "暗巷交易",
      startChapter: 1,
    })
    const spKeepEmpty = await runSubplotUpsert("/proj-sp-w28", {
      id: spMinimal.item.id,
      notes: "暂无进展",
    })
    expect(spKeepEmpty.item.resolvedChapter).toBeUndefined()
    expect(spKeepEmpty.item.lastSeenChapter).toBeUndefined()
    expect(spKeepEmpty.item.targetResolutionChapter).toBeUndefined()

    const spOverride = await runSubplotUpsert("/proj-sp-w28", {
      id: spMinimal.item.id,
      progress: ["初遇线人"],
      targetResolutionChapter: 18,
      abandoned: true,
    })
    expect(spOverride.item.progress).toEqual(["初遇线人"])
    expect(spOverride.item.targetResolutionChapter).toBe(18)
    expect(spOverride.item.abandoned).toBe(true)
  })
})
