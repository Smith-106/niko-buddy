// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { createEmptySubplotBoardStore, type BookRules, type SubplotBoardStore, type WorldBlueprint } from "@/lib/novel/canon"
import { createDirectorPipeline, createEmptyStoryCompass, type DirectorPersistedFile, type DirectorSnapshot, type StoryCompass } from "@/lib/novel/director"
import { createEmptyForeshadowingStore, type ForeshadowingStore } from "@/lib/novel/memory"
import {
  parseCompassUpdateParams,
  parseDirectorCommitPhaseParams,
  parseDirectorUpsertWorldParams,
  parseForeshadowingUpsertParams,
  parseRulesUpsertBookRulesParams,
  parseSubplotUpsertParams,
  runCompassUpdate,
  runDirectorCommitPhase,
  runDirectorUpsertWorld,
  runForeshadowingUpsert,
  runRulesUpsertBookRules,
  runSubplotUpsert,
} from "./planning-write-tools"

const passThroughLock = async <T>(_pp: string, fn: () => Promise<T>): Promise<T> => fn()

describe("planning-write-tools — 架构与零 LLM/零深导入边界", () => {
  it("严格零深导入 @/lib/novel/*（仅经 @/lib/novel barrel 导入）且不调用/导入采纳接口", () => {
    const src = readFileSync(resolve(process.cwd(), "src/lib/mcp/planning-write-tools.ts"), "utf8")
    const ALLOWED_NOVEL_BARREL_RE = /^@\/lib\/novel(?:\/(?:canon|chapter|character|context|control-plane|de-ai|director|export-kit|governance|memory|pipeline|review|skills|tools))?$/
    for (const match of src.matchAll(/from\s+["'](@\/lib\/novel[^"']*)["']/g)) {
      expect(match[1]).toMatch(ALLOWED_NOVEL_BARREL_RE)
    }
    expect(src).not.toMatch(/\bacceptChapterDraft\s*\(/)
    expect(src).not.toMatch(/import\s*\{[\s\S]*?\bacceptChapterDraft\b/)
  })
})

describe("planning-write-tools — 1. director.upsert_world", () => {
  it("支持 merge / replace / fillMissingRequired 与可选 null 容错，零 LLM 且不改正式章", async () => {
    let saved: WorldBlueprint | null = null
    const res1 = await runDirectorUpsertWorld(
      "/proj",
      {
        worldType: "东方玄幻",
        mode: null,
        layers: {
          axioms: ["灵气守恒", "灵气守恒"],
          background: ["三千年前天倾"],
          magicSystem: null,
        },
        crossRefs: [{ from: "axioms", to: "background", term: "三千年前天倾" }],
        fillMissingRequired: true,
      },
      {
        withLock: passThroughLock,
        loadWorldBlueprint: async () => saved,
        saveWorldBlueprint: async (_pp, bp) => {
          saved = bp
        },
        loadDirectorPersisted: async () => ({
          fileVersion: 1,
          state: createDirectorPipeline(),
          ideaInput: { title: "青云录", genre: "东方玄幻", coreConflict: "正魔决战" },
        }),
      },
    )

    expect(res1.meta).toEqual({ llmCalls: 0, draftFirst: true, formalChaptersMutated: false })
    expect(res1.validation.verdict).toBe("complete")
    expect(res1.missingRequiredLayers).toEqual([])
    const savedBp = saved as WorldBlueprint | null
    expect(savedBp?.layers.axioms).toEqual(["灵气守恒"])
    expect(savedBp?.layers.conflicts?.[0]).toContain("正魔决战")

    const res2 = await runDirectorUpsertWorld(
      "/proj",
      {
        mode: "replace",
        layers: { axioms: ["新公理"] },
      },
      {
        withLock: passThroughLock,
        loadWorldBlueprint: async () => saved,
        saveWorldBlueprint: async (_pp, bp) => {
          saved = bp
        },
      },
    )
    expect(res2.blueprint.layers.axioms).toEqual(["新公理"])
    expect(res2.blueprint.layers.background).toEqual(["三千年前天倾"])
  })

  it("支持 deriveFromEntities 推导并与补丁合并", async () => {
    let saved: WorldBlueprint | null = null
    const deriveSpy = vi.fn(async () => ({
      version: "1.0",
      worldType: "奇幻",
      layers: { geography: ["长安城"] },
      crossRefs: [],
    }))
    const res = await runDirectorUpsertWorld(
      "/proj",
      { worldType: "奇幻", deriveFromEntities: true, layers: { axioms: ["等价交换"] } },
      {
        withLock: passThroughLock,
        loadWorldBlueprint: async () => saved,
        saveWorldBlueprint: async (_pp, bp) => {
          saved = bp
        },
        deriveWorldBlueprint: deriveSpy,
        loadDirectorPersisted: async () => ({
          fileVersion: 1,
          state: createDirectorPipeline(),
          ideaInput: { title: "书", genre: "奇幻", coreConflict: "争" },
        }),
      },
    )
    expect(deriveSpy).toHaveBeenCalledTimes(1)
    expect(res.blueprint.layers.geography).toEqual(["长安城"])
    expect(res.blueprint.layers.axioms).toEqual(["等价交换"])
  })

  it("拒绝空参数、未知世界层、未知键与未打开项目", async () => {
    await expect(runDirectorUpsertWorld("", { worldType: "x" })).rejects.toThrow("需要已打开的项目")
    await expect(runDirectorUpsertWorld("/proj", {})).rejects.toThrow("至少需提供")
    await expect(
      runDirectorUpsertWorld("/proj", { layers: { bogus: ["a"] } }),
    ).rejects.toThrow("未知世界层")
    await expect(
      runDirectorUpsertWorld("/proj", { worldType: "x", extra: null }),
    ).rejects.toThrow("未知参数")
  })

  it("STD-W2-06: 导出共享同步解析器在 strict 与 stripUnknownKeys 模式下保持干净载荷与深层校验", () => {
    expect(() =>
      parseDirectorUpsertWorldParams({ worldType: "玄幻", extra: 1 }),
    ).toThrow("未知参数")

    const parsedWorld = parseDirectorUpsertWorldParams(
      {
        worldType: "  东方仙侠  ",
        mode: null,
        layers: { axioms: [" 灵气 ", "灵气"], magicSystem: null },
        extraUnknown: "ignored",
      },
      { toolName: "director_upsert_world", stripUnknownKeys: true },
    )
    expect(parsedWorld.mode).toBe("merge")
    expect(parsedWorld.deriveFromEntities).toBe(false)
    expect(parsedWorld.cleanParams).toEqual({
      worldType: "东方仙侠",
      layers: { axioms: ["灵气"] },
    })
    expect("mode" in parsedWorld.cleanParams).toBe(false)
    expect("deriveFromEntities" in parsedWorld.cleanParams).toBe(false)

    expect(() =>
      parseDirectorUpsertWorldParams(
        { layers: { bogus: ["a"] } },
        { toolName: "director_upsert_world", stripUnknownKeys: true },
      ),
    ).toThrow("未知世界层")
    expect(() =>
      parseDirectorUpsertWorldParams(
        { crossRefs: [{ from: "axioms", to: "bogus", term: "t" }] },
        { toolName: "director_upsert_world", stripUnknownKeys: true },
      ),
    ).toThrow("合法世界层")

    const parsedRules = parseRulesUpsertBookRulesParams(
      {
        prohibitions: [" 禁开挂 ", "禁开挂"],
        protagonist: { name: "  林澈  ", personalityLock: [" 冷静 "], behavioralConstraints: null },
        fanficMode: null,
        rogue: true,
      },
      { toolName: "rules_upsert_book_rules", stripUnknownKeys: true },
    )
    expect(parsedRules.mode).toBe("merge")
    expect(parsedRules.cleanParams).toEqual({
      prohibitions: ["禁开挂"],
      protagonist: { name: "林澈", personalityLock: ["冷静"] },
    })
    expect(() =>
      parseRulesUpsertBookRulesParams(
        { protagonist: { name: "   " } },
        { toolName: "rules_upsert_book_rules", stripUnknownKeys: true },
      ),
    ).toThrow("protagonist.name")
  })
})

describe("planning-write-tools — 2. director.commit_phase", () => {
  function emptySnapshot(idea: { title: string; genre: string; coreConflict: string }): DirectorSnapshot {
    return {
      idea,
      worldComplete: false,
      protagonistNamed: false,
      antagonistNamed: false,
      frameworkChosen: false,
      volumesPlanned: false,
      firstChapterReady: false,
    }
  }

  it("严格走真实阶段门：idea 过门推进至 world；world 残缺时绝不绕过门；补齐后推进至 character", async () => {
    let persisted: DirectorPersistedFile = {
      fileVersion: 1,
      state: createDirectorPipeline(),
      ideaInput: { title: "", genre: "", coreConflict: "" },
    }
    let bp: WorldBlueprint | null = null

    const commit1 = await runDirectorCommitPhase(
      "/proj",
      {
        idea: { title: "租借之躯", genre: "都市异能", coreConflict: "赎回本体" },
        expectedPhase: "idea",
        persistOnBlocked: null,
      },
      {
        withLock: passThroughLock,
        loadDirectorPersisted: async () => persisted,
        saveDirectorPersisted: async (_pp, f) => {
          persisted = f
        },
        collectProjectSnapshot: async (_pp, idea) => emptySnapshot(idea),
        loadWorldBlueprint: async () => bp,
      },
    )
    expect(commit1.advanced).toBe(true)
    expect(commit1.previousPhase).toBe("idea")
    expect(commit1.currentPhase).toBe("world")
    expect(commit1.state.statuses.idea).toBe("done")
    expect(commit1.meta.llmCalls).toBe(0)

    // Phase 2 未补齐世界蓝图 → 必须阻断，且默认不污染 retryCount
    const blocked = await runDirectorCommitPhase(
      "/proj",
      { expectedPhase: "world" },
      {
        withLock: passThroughLock,
        loadDirectorPersisted: async () => persisted,
        saveDirectorPersisted: async (_pp, f) => {
          persisted = f
        },
        collectProjectSnapshot: async (_pp, idea) => emptySnapshot(idea),
        loadWorldBlueprint: async () => bp,
      },
    )
    expect(blocked.advanced).toBe(false)
    expect(blocked.persisted).toBe(false)
    expect(blocked.blockedReason).toContain("世界骨架未完备")
    expect(blocked.currentPhase).toBe("world")

    // 补齐 5 必填层后 → 真实过门推进至 character
    bp = {
      version: "1.0",
      worldType: "都市异能",
      layers: {
        axioms: ["法则"],
        background: ["背景"],
        geography: ["地理"],
        cultures: ["文化"],
        conflicts: ["冲突"],
      },
    }
    const commit2 = await runDirectorCommitPhase(
      "/proj",
      { expectedPhase: "world" },
      {
        withLock: passThroughLock,
        loadDirectorPersisted: async () => persisted,
        saveDirectorPersisted: async (_pp, f) => {
          persisted = f
        },
        collectProjectSnapshot: async (_pp, idea) => emptySnapshot(idea),
        loadWorldBlueprint: async () => bp,
      },
    )
    expect(commit2.advanced).toBe(true)
    expect(commit2.currentPhase).toBe("character")
    expect(commit2.state.statuses.world).toBe("done")
  })

  it("expectedPhase 不匹配时抛错且不落盘；已完成管线保持幂等不回退", async () => {
    const saveSpy = vi.fn(async () => {})
    await expect(
      runDirectorCommitPhase(
        "/proj",
        { expectedPhase: "outline" },
        {
          withLock: passThroughLock,
          loadDirectorPersisted: async () => ({
            fileVersion: 1,
            state: createDirectorPipeline(),
            ideaInput: { title: "a", genre: "b", coreConflict: "c" },
          }),
          saveDirectorPersisted: saveSpy,
          collectProjectSnapshot: async (_pp, idea) => emptySnapshot(idea),
        },
      ),
    ).rejects.toThrow("expectedPhase 不匹配")
    expect(saveSpy).not.toHaveBeenCalled()

    const doneState = createDirectorPipeline()
    doneState.currentPhase = "chapters"
    doneState.statuses = {
      idea: "done",
      world: "done",
      character: "done",
      outline: "done",
      chapters: "done",
    }
    const doneRes = await runDirectorCommitPhase(
      "/proj",
      {},
      {
        withLock: passThroughLock,
        loadDirectorPersisted: async () => ({
          fileVersion: 1,
          state: doneState,
          ideaInput: { title: "a", genre: "b", coreConflict: "c" },
        }),
        saveDirectorPersisted: saveSpy,
        collectProjectSnapshot: async (_pp, idea) => emptySnapshot(idea),
      },
    )
    expect(doneRes.alreadyCompleted).toBe(true)
    expect(doneRes.completed).toBe(true)
    expect(doneRes.advanced).toBe(false)
    expect(saveSpy).not.toHaveBeenCalled()
  })
})

describe("planning-write-tools — 3. rules.upsert_book_rules", () => {
  it("支持 merge 去重与 replace 全量替换，并产出 promptFragment", async () => {
    let saved: BookRules | null = null
    const deps = {
      withLock: passThroughLock,
      loadBookRules: async () => saved,
      saveBookRules: async (_pp: string, rules: BookRules) => {
        saved = rules
      },
    }

    const r1 = await runRulesUpsertBookRules(
      "/proj",
      {
        prohibitions: ["主角死亡"],
        protagonist: { name: "林澈", personalityLock: ["冷静"], behavioralConstraints: null },
        genreLock: { primary: "刑侦", forbidden: ["修仙"] },
        eraConstraints: { enabled: true, anachronismTerms: ["智能手机"], period: "1990s" },
        fanficMode: null,
      },
      deps,
    )
    expect(r1.rules.prohibitions).toEqual(["主角死亡"])
    expect(r1.promptFragment).toContain("林澈 性格锁：冷静")
    expect(r1.meta.llmCalls).toBe(0)

    const r2 = await runRulesUpsertBookRules(
      "/proj",
      {
        prohibitions: ["主角死亡", "降智"],
        allowedDeviations: ["梦境片段"],
      },
      deps,
    )
    expect(r2.rules.prohibitions).toEqual(["主角死亡", "降智"])
    expect(r2.rules.protagonist?.name).toBe("林澈")

    const r3 = await runRulesUpsertBookRules("/proj", { mode: "replace" }, deps)
    expect(r3.rules.prohibitions).toEqual([])
    expect(r3.rules.protagonist).toBeUndefined()
  })

  it("Wave P0: rules.upsert_book_rules 在 merge 模式下保留既有 eraConstraints.severity/exemptContexts 与同人扩展字段", async () => {
    let saved: BookRules | null = {
      version: "1.0",
      prohibitions: ["旧禁项"],
      allowedDeviations: [],
      eraConstraints: {
        enabled: true,
        anachronismTerms: ["塑料"],
        period: "大宋",
        severity: "error",
        exemptContexts: ["梦境"],
      },
      fanficMode: "au",
      auDeviations: ["主角提前觉醒"],
      canonLockNames: ["原著反派"],
    }
    const deps = {
      withLock: passThroughLock,
      loadBookRules: async () => saved,
      saveBookRules: async (_pp: string, rules: BookRules) => {
        saved = rules
      },
    }
    const res = await runRulesUpsertBookRules(
      "/proj",
      {
        eraConstraints: { enabled: true, anachronismTerms: ["微信"], period: "北宋" },
      },
      deps,
    )
    expect(res.rules.eraConstraints?.severity).toBe("error")
    expect(res.rules.eraConstraints?.exemptContexts).toEqual(["梦境"])
    expect(res.rules.eraConstraints?.anachronismTerms).toEqual(["塑料", "微信"])
    expect(res.rules.auDeviations).toEqual(["主角提前觉醒"])
    expect(res.rules.canonLockNames).toEqual(["原著反派"])

    // Review fix HIGH-03: 显式传入 eraConstraints.severity 与 exemptContexts 可写入且校验非法 severity
    const resExplicit = await runRulesUpsertBookRules(
      "/proj",
      {
        mode: "replace",
        eraConstraints: {
          enabled: true,
          anachronismTerms: ["智能手机"],
          period: "北宋",
          severity: "error",
          exemptContexts: ["前世梦境"],
        },
      },
      deps,
    )
    expect(resExplicit.rules.eraConstraints?.severity).toBe("error")
    expect(resExplicit.rules.eraConstraints?.exemptContexts).toEqual(["前世梦境"])
    await expect(
      runRulesUpsertBookRules(
        "/proj",
        { eraConstraints: { enabled: true, severity: "block" } },
        deps,
      ),
    ).rejects.toThrow("eraConstraints.severity")
  })

  it("拒绝空 merge 与非法 fanficMode", async () => {
    await expect(runRulesUpsertBookRules("/proj", {})).rejects.toThrow("至少需提供一个规则字段")
    await expect(
      runRulesUpsertBookRules("/proj", { fanficMode: "bad" }),
    ).rejects.toThrow("fanficMode")
  })

  it("DEF-W2-003: world-blueprint / book-rules 读取失败时 upsert 工具 fail-closed 绝不覆盖落盘", async () => {
    const saveBp = vi.fn()
    await expect(
      runDirectorUpsertWorld(
        "/proj",
        { layers: { geography: ["长安"] } },
        {
          withLock: passThroughLock,
          loadWorldBlueprint: async () => {
            throw new Error("Failed to parse world-blueprint.json: Unexpected end")
          },
          saveWorldBlueprint: saveBp,
        },
      ),
    ).rejects.toThrow(/Failed to parse world-blueprint\.json/)
    expect(saveBp).not.toHaveBeenCalled()

    const saveRules = vi.fn()
    await expect(
      runRulesUpsertBookRules(
        "/proj",
        { prohibitions: ["禁项"] },
        {
          withLock: passThroughLock,
          loadBookRules: async () => {
            throw new Error("Failed to parse book-rules.json: Unexpected end")
          },
          saveBookRules: saveRules,
        },
      ),
    ).rejects.toThrow(/Failed to parse book-rules\.json/)
    expect(saveRules).not.toHaveBeenCalled()
  })
})

describe("planning-write-tools — 4. compass.update", () => {
  it("更新终局方向、增删活跃长线并宣告收官卷", async () => {
    let compass: StoryCompass = createEmptyStoryCompass("2026-01-01T00:00:00Z")
    const deps = {
      withLock: passThroughLock,
      loadStoryCompass: async () => compass,
      saveStoryCompass: async (_pp: string, next: StoryCompass) => {
        compass = next
      },
      now: () => "2026-11-27T00:00:00Z",
    }

    const r1 = await runCompassUpdate(
      "/proj",
      {
        endingDirection: "在权力与良知间抉择",
        newThreads: ["古玉之谜", "旧案真相"],
        estimatedScale: "预计 4-6 卷",
        resolvedThreads: null,
      },
      deps,
    )
    expect(r1.compass.openThreads).toEqual(["古玉之谜", "旧案真相"])
    expect(r1.addedThreads).toEqual(["古玉之谜", "旧案真相"])
    expect(r1.openThreadCount).toBe(2)

    const r2 = await runCompassUpdate(
      "/proj",
      { resolvedThreads: ["旧案真相"], declareFinalVolume: 5 },
      deps,
    )
    expect(r2.compass.openThreads).toEqual(["古玉之谜"])
    expect(r2.removedThreads).toEqual(["旧案真相"])
    expect(r2.compass.finalVolumeDeclared).toBe(true)
    expect(r2.compass.finalVolumeNumber).toBe(5)
  })

  it("拒绝空参数与越界收官卷号", async () => {
    await expect(runCompassUpdate("/proj", {})).rejects.toThrow("至少需提供")
    await expect(
      runCompassUpdate("/proj", { declareFinalVolume: 0 }),
    ).rejects.toThrow("declareFinalVolume")
  })
})

describe("planning-write-tools — 5. foreshadowing.upsert", () => {
  it("新建自动生成稳定 ASCII id、按 id/name 更新并执行 markAbandoned 转移守卫", async () => {
    let store: ForeshadowingStore = createEmptyForeshadowingStore()
    const deps = {
      withLock: passThroughLock,
      loadForeshadowingTracker: async () => store,
      saveForeshadowingTracker: async (_pp: string, next: ForeshadowingStore) => {
        store = next
      },
      now: () => "2026-11-27T00:00:00Z",
    }

    const created = await runForeshadowingUpsert(
      "/proj",
      {
        name: "青铜古镜",
        description: "映出前世残影",
        plantedChapter: 1,
        relatedCharacters: ["林澈"],
        resolvedChapter: null,
      },
      deps,
    )
    expect(created.action).toBe("created")
    expect(created.item.id).toMatch(/^fs_[a-f0-9]{12}$/)
    expect(created.activeCount).toBe(1)

    const resolved = await runForeshadowingUpsert(
      "/proj",
      {
        id: created.item.id,
        status: "resolved",
        advancedChapters: [5, 3, 5],
        resolvedChapter: 12,
      },
      deps,
    )
    expect(resolved.action).toBe("updated")
    expect(resolved.item.advancedChapters).toEqual([3, 5])
    expect(resolved.item.resolvedChapter).toBe(12)
    expect(resolved.activeCount).toBe(0)

    // 已 resolved 的伏笔禁止改回 abandoned（复用 markAbandoned 守卫）
    await expect(
      runForeshadowingUpsert("/proj", { id: created.item.id, status: "abandoned" }, deps),
    ).rejects.toThrow("无法废弃")
  })

  it("拒绝缺少 id/name 与新建直接 abandoned", async () => {
    await expect(runForeshadowingUpsert("/proj", {})).rejects.toThrow("至少需提供")
    await expect(
      runForeshadowingUpsert("/proj", { name: "废伏笔", status: "abandoned" }, {
        withLock: passThroughLock,
        loadForeshadowingTracker: async () => createEmptyForeshadowingStore(),
        saveForeshadowingTracker: async () => {},
      }),
    ).rejects.toThrow("不允许直接设为 abandoned")
  })

  it("STD-W2-06: validateAsciiId 统一 trim 伏笔 id 并供共享解析器拦截空白与非法嵌套章节号", async () => {
    let store: ForeshadowingStore = createEmptyForeshadowingStore()
    const deps = {
      withLock: passThroughLock,
      loadForeshadowingTracker: async () => store,
      saveForeshadowingTracker: async (_pp: string, next: ForeshadowingStore) => {
        store = next
      },
      now: () => "2026-11-30T00:00:00Z",
    }

    const created = await runForeshadowingUpsert(
      "/proj",
      { id: "  fs_custom_1  ", name: "  青铜铃铛  " },
      deps,
    )
    expect(created.action).toBe("created")
    expect(created.item.id).toBe("fs_custom_1")
    expect(created.item.name).toBe("青铜铃铛")

    const updated = await runForeshadowingUpsert(
      "/proj",
      { id: "\tfs_custom_1 ", status: "advanced", advancedChapters: [5, 2] },
      deps,
    )
    expect(updated.action).toBe("updated")
    expect(updated.item.id).toBe("fs_custom_1")
    expect(updated.item.advancedChapters).toEqual([2, 5])

    await expect(runForeshadowingUpsert("/proj", { id: "   ", name: "无效" }, deps)).rejects.toThrow("ASCII")

    const parsedFs = parseForeshadowingUpsertParams(
      { id: "  fs_1  ", name: " 铜钥匙 ", resolvedChapter: null, extra: 1 },
      { toolName: "foreshadowing_upsert", stripUnknownKeys: true },
    )
    expect(parsedFs.id).toBe("fs_1")
    expect(parsedFs.cleanParams).toEqual({ id: "fs_1", name: "铜钥匙" })
    expect(() =>
      parseForeshadowingUpsertParams(
        { name: "铜钥匙", advancedChapters: [0] },
        { toolName: "foreshadowing_upsert", stripUnknownKeys: true },
      ),
    ).toThrow("advancedChapters[0]")
  })
})

describe("planning-write-tools — 6. subplot.upsert", () => {
  it("创建并按 title/id 更新支线，追加去重 progressEntry", async () => {
    let store: SubplotBoardStore = createEmptySubplotBoardStore()
    const deps = {
      withLock: passThroughLock,
      loadSubplotBoard: async () => store,
      saveSubplotBoard: async (_pp: string, next: SubplotBoardStore) => {
        store = next
      },
      now: () => "2026-11-27T00:00:00Z",
    }

    const created = await runSubplotUpsert(
      "/proj",
      {
        title: "旧港区失踪案",
        startChapter: 2,
        targetResolutionChapter: 25,
        summary: "调查三年前船员失踪真相",
        progressEntry: "第2章拿到残缺航海志",
        notes: null,
      },
      deps,
    )
    expect(created.action).toBe("created")
    expect(created.item.id).toMatch(/^sp_[a-f0-9]{12}$/)
    expect(created.item.progress).toEqual(["第2章拿到残缺航海志"])
    expect(created.activeCount).toBe(1)

    const updated = await runSubplotUpsert(
      "/proj",
      {
        id: created.item.id,
        lastSeenChapter: 8,
        progressEntry: "第8章锁定幕后船东",
        status: "resolved",
        resolvedChapter: 24,
      },
      deps,
    )
    expect(updated.action).toBe("updated")
    expect(updated.item.progress).toEqual(["第2章拿到残缺航海志", "第8章锁定幕后船东"])
    expect(updated.activeCount).toBe(0)
  })

  it("拒绝缺少 id/title 与非法 status", async () => {
    await expect(runSubplotUpsert("/proj", {})).rejects.toThrow("至少需提供")
    await expect(
      runSubplotUpsert("/proj", { title: "支线", status: "invalid" }),
    ).rejects.toThrow("status")
  })
})

describe("planning-write-tools — 新增 3 工具 Parser 向后兼容再导出与执行校验同源", () => {
  it("从 planning-write-tools 再导出的 parseDirectorCommitPhaseParams / parseCompassUpdateParams / parseSubplotUpsertParams 可正常解析与报错", async () => {
    const commitParsed = parseDirectorCommitPhaseParams(
      { idea: { title: " 踏天行 " }, expectedPhase: "idea", persistOnBlocked: true },
      { toolName: "director_commit_phase" },
    )
    expect(commitParsed.ideaPatch).toEqual({ title: "踏天行" })
    expect(commitParsed.expectedPhase).toBe("idea")
    expect(commitParsed.persistOnBlocked).toBe(true)
    expect(() =>
      parseDirectorCommitPhaseParams({ expectedPhase: "invalid" }, { toolName: "director_commit_phase" }),
    ).toThrow("director_commit_phase: `expectedPhase`")

    const compassParsed = parseCompassUpdateParams(
      { newThreads: ["线索甲", "线索甲"], declareFinalVolume: 3 },
      { toolName: "compass_update" },
    )
    expect(compassParsed.patch).toEqual({ newThreads: ["线索甲"], declareFinalVolume: 3 })
    await expect(runCompassUpdate("/proj", { extra: 1 })).rejects.toThrow("未知参数 `extra`")

    const subplotParsed = parseSubplotUpsertParams(
      { id: "sub_01", title: " 北境暗线 ", status: "active", progressEntry: " 启程 " },
      { toolName: "subplot_upsert" },
    )
    expect(subplotParsed.cleanParams).toEqual({
      id: "sub_01",
      title: "北境暗线",
      status: "active",
      progressEntry: "启程",
    })
    await expect(runSubplotUpsert("/proj", { id: "sub_01", extra: 1 })).rejects.toThrow(
      "未知参数 `extra`",
    )
  })

  it("覆盖 director/compass/foreshadowing/subplot 碰撞 ID、缺名拒写与默认锁时间路径", async () => {
    const donePipeline = createDirectorPipeline()
    donePipeline.currentPhase = "chapters"
    donePipeline.statuses = {
      idea: "done",
      world: "done",
      character: "done",
      outline: "done",
      chapters: "done",
    }
    let savedIdeaTitle = ""
    const alreadyDone = await runDirectorCommitPhase(
      "/proj",
      { idea: { title: "新书名" } },
      {
        withLock: passThroughLock,
        loadDirectorPersisted: async () => ({
          fileVersion: 1,
          state: donePipeline,
          ideaInput: { title: "旧书", genre: "仙侠", coreConflict: "求道" },
        }),
        collectProjectSnapshot: async (_pp, idea) => ({
          idea,
          worldComplete: true,
          protagonistNamed: true,
          antagonistNamed: true,
          frameworkChosen: true,
          volumesPlanned: true,
          firstChapterReady: true,
        }),
        loadWorldBlueprint: async () => null,
        saveDirectorPersisted: async (_pp, data) => {
          savedIdeaTitle = data.ideaInput.title
        },
      },
    )
    expect(alreadyDone.alreadyCompleted).toBe(true)
    expect(alreadyDone.persisted).toBe(true)
    expect(savedIdeaTitle).toBe("新书名")

    await expect(
      runDirectorCommitPhase("/proj", { expectedPhase: "idea" }, {
        withLock: passThroughLock,
        loadDirectorPersisted: async () => ({
          fileVersion: 1,
          state: donePipeline,
          ideaInput: { title: "旧书", genre: "仙侠", coreConflict: "求道" },
        }),
      }),
    ).rejects.toThrow("expectedPhase 不匹配")

    const deriveSpy = vi.fn(async (_pp: string, wt = "fantasy"): Promise<WorldBlueprint> => ({
      version: "1.0",
      worldType: wt,
      layers: { axioms: ["灵脉"] },
      crossRefs: [],
    }))
    await runDirectorUpsertWorld(
      "/proj",
      { deriveFromEntities: true, fillMissingRequired: false },
      {
        loadWorldBlueprint: async () => null,
        saveWorldBlueprint: async () => {},
        deriveWorldBlueprint: deriveSpy,
        loadDirectorPersisted: async () => {
          throw new Error("no director")
        },
      },
    )
    expect(deriveSpy).toHaveBeenCalledTimes(1)

    let fsStore: ForeshadowingStore = createEmptyForeshadowingStore()
    const fsDeps = {
      loadForeshadowingTracker: async () => fsStore,
      saveForeshadowingTracker: async (_pp: string, next: ForeshadowingStore) => {
        fsStore = next
      },
    }
    const fs1 = await runForeshadowingUpsert("/proj", { name: "铜铃" }, fsDeps)
    expect(fs1.item.id).toMatch(/^fs_/)
    const dupDigestId = fs1.item.id
    fsStore.items[0] = { ...fsStore.items[0], name: "改名占位" }
    const fs2 = await runForeshadowingUpsert("/proj", { name: "铜铃", advancedChapters: [2] }, fsDeps)
    expect(fs2.item.id).toBe(`${dupDigestId}_2`)
    await expect(runForeshadowingUpsert("/proj", { id: "fs_missing" }, fsDeps)).rejects.toThrow("必须提供 `name`")

    let spStore: SubplotBoardStore = createEmptySubplotBoardStore()
    const spDeps = {
      loadSubplotBoard: async () => spStore,
      saveSubplotBoard: async (_pp: string, next: SubplotBoardStore) => {
        spStore = next
      },
    }
    const sp1 = await runSubplotUpsert("/proj", { title: "暗线甲" }, spDeps)
    spStore.items[0] = { ...spStore.items[0], title: "改标题占位" }
    const sp2 = await runSubplotUpsert("/proj", { title: "暗线甲", progressEntry: "线索1" }, spDeps)
    expect(sp2.item.id).toBe(`${sp1.item.id}_2`)
    await expect(runSubplotUpsert("/proj", { id: "sp_missing" }, spDeps)).rejects.toThrow("必须提供 `title`")
  })

  it("Wave A: rules.upsert_book_rules 校验并落盘熔断上限、质量门槛与叹号拆分策略", async () => {
    let saved: BookRules | null = null
    const deps = {
      withLock: passThroughLock,
      loadBookRules: async () => saved,
      saveBookRules: async (_pp: string, rules: BookRules) => {
        saved = rules
      },
    }
    const merged = await runRulesUpsertBookRules(
      "/proj",
      {
        mode: "merge",
        maxRevisionRounds: 10,
        stagnationFuseWindow: 4,
        minOverallScore: 8.8,
        minDimensionScore: 7.8,
        requireAllSixDimensions: true,
        blockReadyOnQualityWarning: true,
        punctuationPolicy: {
          allowNarrationExclamation: false,
          narrationExclamationMaxPerK: 0,
          dialogueExclamationMaxPerK: 12,
        },
      },
      deps,
    )
    expect(merged.rules.maxRevisionRounds).toBe(10)
    expect(merged.rules.stagnationFuseWindow).toBe(4)
    expect(merged.rules.minOverallScore).toBe(8.8)
    expect(merged.rules.minDimensionScore).toBe(7.8)
    expect(merged.rules.requireAllSixDimensions).toBe(true)
    expect(merged.rules.blockReadyOnQualityWarning).toBe(true)
    expect(merged.rules.punctuationPolicy).toEqual({
      allowNarrationExclamation: false,
      narrationExclamationMaxPerK: 0,
      dialogueExclamationMaxPerK: 12,
    })

    expect(() => parseRulesUpsertBookRulesParams({ maxRevisionRounds: 20 })).toThrow()
    expect(() => parseRulesUpsertBookRulesParams({ maxRevisionRounds: 3 })).toThrow()
    expect(() => parseRulesUpsertBookRulesParams({ minOverallScore: 11 })).toThrow()
    expect(() => parseRulesUpsertBookRulesParams({ minDimensionScore: -1 })).toThrow()
  })

  it("Issue #150: 全部 6 项规划写工具强制校验 planning 租约并剥离 leaseHolder/leaseEtag 兼容严格白名单", async () => {
    const assertLease = vi.fn(async (_pp: string, input: { resource: string; holder?: string; etag?: string }) => {
      if (input.resource === "planning" && (input.holder !== "architect-1" || input.etag !== "etag-ok")) {
        return {
          ok: false as const,
          code: "LEASE_CONFLICT" as const,
          resource: "planning",
          activeLease: {
            resource: "planning",
            holder: "architect-1",
            etag: "etag-ok",
            acquiredAt: 1,
            renewedAt: 1,
            expiresAt: 9_999_999_999_999,
            revision: 1,
          },
        }
      }
      return { ok: true as const, leaseEnforced: true, resource: input.resource }
    })

    const saveWorld = vi.fn(async () => {})
    const saveDirector = vi.fn(async () => {})
    const saveRules = vi.fn(async () => {})
    const saveCompass = vi.fn(async () => {})
    const saveForeshadow = vi.fn(async () => {})
    const saveSubplot = vi.fn(async () => {})

    const directorPersisted: DirectorPersistedFile = {
      fileVersion: 1,
      state: createDirectorPipeline(),
      ideaInput: { title: "书名", genre: "玄幻", coreConflict: "冲突" },
    }
    const snapshot: DirectorSnapshot = {
      idea: directorPersisted.ideaInput,
      worldComplete: false,
      protagonistNamed: false,
      antagonistNamed: false,
      frameworkChosen: false,
      volumesPlanned: false,
      firstChapterReady: false,
    }

    // 1) 全部 6 工具无匹配租约时均报 LEASE_CONFLICT 且零写盘
    await expect(
      runDirectorUpsertWorld("/proj", { layers: { axioms: ["A"] } }, {
        withLock: passThroughLock,
        assertLease,
        loadWorldBlueprint: async () => null,
        saveWorldBlueprint: saveWorld,
      }),
    ).rejects.toThrow("LEASE_CONFLICT")
    await expect(
      runDirectorCommitPhase("/proj", { persistOnBlocked: true }, {
        withLock: passThroughLock,
        assertLease,
        loadDirectorPersisted: async () => directorPersisted,
        saveDirectorPersisted: saveDirector,
        collectProjectSnapshot: async () => snapshot,
      }),
    ).rejects.toThrow("LEASE_CONFLICT")
    await expect(
      runRulesUpsertBookRules("/proj", { prohibitions: ["禁现代梗"] }, {
        withLock: passThroughLock,
        assertLease,
        loadBookRules: async () => null,
        saveBookRules: saveRules,
      }),
    ).rejects.toThrow("LEASE_CONFLICT")
    await expect(
      runCompassUpdate("/proj", { endingDirection: "新结局" }, {
        withLock: passThroughLock,
        assertLease,
        loadStoryCompass: async () => createEmptyStoryCompass(),
        saveStoryCompass: saveCompass,
      }),
    ).rejects.toThrow("LEASE_CONFLICT")
    await expect(
      runForeshadowingUpsert("/proj", { name: "断剑" }, {
        withLock: passThroughLock,
        assertLease,
        loadForeshadowingTracker: async () => createEmptyForeshadowingStore(),
        saveForeshadowingTracker: saveForeshadow,
      }),
    ).rejects.toThrow("LEASE_CONFLICT")
    await expect(
      runSubplotUpsert("/proj", { title: "暗线" }, {
        withLock: passThroughLock,
        assertLease,
        loadSubplotBoard: async () => createEmptySubplotBoardStore(),
        saveSubplotBoard: saveSubplot,
      }),
    ).rejects.toThrow("LEASE_CONFLICT")

    expect(saveWorld).not.toHaveBeenCalled()
    expect(saveDirector).not.toHaveBeenCalled()
    expect(saveRules).not.toHaveBeenCalled()
    expect(saveCompass).not.toHaveBeenCalled()
    expect(saveForeshadow).not.toHaveBeenCalled()
    expect(saveSubplot).not.toHaveBeenCalled()

    // 2) 传入合法 leaseHolder + leaseEtag 时，既通过严格参数白名单也通过租约校验并成功写盘
    const auth = { leaseHolder: "architect-1", leaseEtag: "etag-ok" }
    const okCompass = await runCompassUpdate(
      "/proj",
      { ...auth, endingDirection: "新结局" },
      {
        withLock: passThroughLock,
        assertLease,
        loadStoryCompass: async () => createEmptyStoryCompass(),
        saveStoryCompass: saveCompass,
      },
    )
    expect(okCompass.compass.endingDirection).toBe("新结局")
    expect(saveCompass).toHaveBeenCalledTimes(1)

    const okFs = await runForeshadowingUpsert(
      "/proj",
      { ...auth, name: "断剑" },
      {
        withLock: passThroughLock,
        assertLease,
        loadForeshadowingTracker: async () => createEmptyForeshadowingStore(),
        saveForeshadowingTracker: saveForeshadow,
      },
    )
    expect(okFs.item.name).toBe("断剑")
    expect(saveForeshadow).toHaveBeenCalledTimes(1)
  })
})
