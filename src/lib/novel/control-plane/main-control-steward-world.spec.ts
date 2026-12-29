// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * main-control-steward-world.spec — 世界引擎与正典资产域总管（world_studio）完整单元测试。
 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { CanonUpsertEntitiesResponse } from "@/types/canon-wire"
import type { NovelConfig } from "@/types/app-config"
import type { FileNode } from "@/types/wiki"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import type { LibraryArtifact, LibraryId } from "../memory/asset-library"
import type { AssetLibrarySnapshot } from "../memory/asset-library-store"
import type { CanonFact, CanonSearchHit } from "../canon/canon-graph-client"
import type { PersistNovelConfigPatchInput } from "../novel-config-persist"
import type { RelationshipMigrationResult } from "../character/relationship-migration"
import type {
  WorldAxiomRule,
  WorldBlueprint,
  WorldLocationNode,
  WorldPlaneRule,
  WorldPowerSystemSpec,
} from "../planning/world-blueprint"

const hoisted = vi.hoisted(() => ({
  loadWorldBlueprint: vi.fn<(projectPath: string) => Promise<WorldBlueprint | null>>(),
  saveWorldBlueprint: vi.fn<(projectPath: string, bp: WorldBlueprint) => Promise<void>>(),
  loadAllAssetLibrarySnapshots: vi.fn<(projectPath: string) => Promise<AssetLibrarySnapshot[]>>(),
  loadAssetLibraryArtifact: vi.fn<(projectPath: string, libraryId: LibraryId) => Promise<LibraryArtifact | null>>(),
  migrateRelationshipLibrary: vi.fn<(projectPath: string) => Promise<RelationshipMigrationResult>>(),
  queryCanonEdges: vi.fn<(projectPath: string, filter?: Record<string, unknown>) => Promise<CanonFact[]>>(),
  searchCanonHybrid: vi.fn<(projectPath: string, query: string, opts?: Record<string, unknown>) => Promise<CanonSearchHit[]>>(),
  getCanonRevision: vi.fn<(projectPath: string) => Promise<number>>(),
  loadDivergenceTrace: vi.fn<(projectPath: string) => Promise<string>>(),
  canonUpsertEntities: vi.fn<(projectId: string, entities: unknown[]) => Promise<CanonUpsertEntitiesResponse>>(),
  listDirectory: vi.fn<(path: string) => Promise<FileNode[]>>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
  persistNovelConfigPatch: vi.fn<(input: PersistNovelConfigPatchInput) => Promise<{ next: NovelConfig }>>(),
  storeBumpDataVersion: vi.fn<() => void>(),
  storeSetNovelConfig: vi.fn<(patch: Partial<NovelConfig>) => void>(),
  getWikiStorePort: vi.fn(),
}))

vi.mock("../planning/world-blueprint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/world-blueprint")>()
  return {
    ...actual,
    loadWorldBlueprint: hoisted.loadWorldBlueprint,
    saveWorldBlueprint: hoisted.saveWorldBlueprint,
  }
})

vi.mock("../memory/asset-library-store", () => ({
  loadAllAssetLibrarySnapshots: hoisted.loadAllAssetLibrarySnapshots,
  loadAssetLibraryArtifact: hoisted.loadAssetLibraryArtifact,
}))

vi.mock("../character/relationship-migration", () => ({
  migrateRelationshipLibrary: hoisted.migrateRelationshipLibrary,
}))

vi.mock("../canon/canon-graph-client", () => ({
  queryCanonEdges: hoisted.queryCanonEdges,
  searchCanonHybrid: hoisted.searchCanonHybrid,
}))

vi.mock("../canon/canon-dual-write", () => ({
  getCanonRevision: hoisted.getCanonRevision,
  loadDivergenceTrace: hoisted.loadDivergenceTrace,
}))

vi.mock("@/commands/canon", () => ({
  canonUpsertEntities: hoisted.canonUpsertEntities,
}))

vi.mock("@/commands/fs", () => ({
  listDirectory: hoisted.listDirectory,
  readFile: hoisted.readFile,
  fileExists: vi.fn(async () => false),
  pathIsDirectory: vi.fn(async () => false),
}))

vi.mock("../novel-config-persist", () => ({
  persistNovelConfigPatch: hoisted.persistNovelConfigPatch,
}))

vi.mock("../host-port", () => ({
  getWikiStorePort: hoisted.getWikiStorePort,
}))

import {
  WORLD_STUDIO_ACTION_TIERS,
  createWorldStudioTool,
} from "./main-control-steward-world"
import { createEmptyWorldBlueprint } from "../planning/world-blueprint"

function makeAxiom(id: string, title: string): WorldAxiomRule {
  return {
    id,
    title,
    statement: `${title}不可违背`,
    authority: "fiction_overrides_reality",
    enforcement: "hard_block",
  }
}

function makePowerSystem(id: string, name: string): WorldPowerSystemSpec {
  return {
    id,
    name,
    direction: "ascending",
    ranks: [{ id: `${id}-r1`, name: "炼气", order: 1 }],
  }
}

function makeLocation(id: string, name: string): WorldLocationNode {
  return { id, name, regionType: "city" }
}

function makePlane(id: string, name: string): WorldPlaneRule {
  return { id, name, ruleOverride: "禁飞" }
}

beforeEach(() => {
  vi.clearAllMocks()
  hoisted.saveWorldBlueprint.mockResolvedValue(undefined)
  hoisted.getWikiStorePort.mockReturnValue({
    getState: () => ({
      project: { id: "proj-1", name: "测试书", path: "/store-proj", createdAt: "2026-12-12" },
      novelConfig: { ...DEFAULT_NOVEL_CONFIG },
      setNovelConfig: hoisted.storeSetNovelConfig,
      bumpDataVersion: hoisted.storeBumpDataVersion,
    }),
  })
})

describe("main-control-steward-world · 权限矩阵与预览", () => {
  it("工具元信息完整，resolvePermission 在 standard 与 high_autonomy 下严守分级与 replace/正典硬确认", () => {
    const stdTool = createWorldStudioTool("/proj", "standard")
    const autoTool = createWorldStudioTool("/proj", "high_autonomy")

    expect(stdTool.name).toBe("world_studio")
    expect(stdTool.category).toBe("action")
    expect(stdTool.permission).toBe("confirm")
    expect(stdTool.parameters.action?.enum).toEqual(Object.keys(WORLD_STUDIO_ACTION_TIERS))

    for (const readAction of [
      "inspect_world",
      "list_knowledge_assets",
      "inspect_canon_graph",
      "list_sources",
      "read_source_file",
      "list_genres_and_modes",
    ]) {
      expect(stdTool.resolvePermission?.({ action: readAction })).toBe("auto")
      expect(autoTool.resolvePermission?.({ action: readAction })).toBe("auto")
    }

    for (const writeAction of [
      "upsert_world_section",
      "migrate_relationship_library",
      "set_project_genre",
    ]) {
      expect(stdTool.resolvePermission?.({ action: writeAction })).toBe("confirm")
      expect(autoTool.resolvePermission?.({ action: writeAction })).toBe("auto")
    }

    // replace / overwrite / destructive 与正典写入、未知/空 action 永远 confirm
    expect(autoTool.resolvePermission?.({ action: "upsert_world_section", mode: "merge" })).toBe("auto")
    expect(autoTool.resolvePermission?.({ action: "upsert_world_section", mode: "replace" })).toBe("confirm")
    expect(autoTool.resolvePermission?.({ action: "upsert_world_section", overwrite: true })).toBe("confirm")
    expect(autoTool.resolvePermission?.({ action: "upsert_world_section", destructive: true })).toBe("confirm")
    expect(stdTool.resolvePermission?.({ action: "upsert_canon_fact" })).toBe("confirm")
    expect(autoTool.resolvePermission?.({ action: "upsert_canon_fact" })).toBe("confirm")
    expect(autoTool.resolvePermission?.({ action: "unknown" })).toBe("confirm")
    expect(autoTool.resolvePermission?.({})).toBe("confirm")
  })

  it("generatePreview 正确标注常规写入与高危确认，并截断超长参数", async () => {
    const tool = createWorldStudioTool("/proj", "standard")

    const mergePreview = await tool.generatePreview?.({
      action: "upsert_world_section",
      mode: "merge",
      layer: "axioms",
    })
    expect(mergePreview).toContain("常规写入")
    expect(mergePreview).toContain("world_studio.upsert_world_section")

    const replacePreview = await tool.generatePreview?.({
      action: "upsert_world_section",
      mode: "replace",
      layer: "axioms",
    })
    expect(replacePreview).toContain("高危确认")

    const canonPreview = await tool.generatePreview?.({ action: "upsert_canon_fact", entityName: "灵脉" })
    expect(canonPreview).toContain("高危确认")

    const unknownPreview = await tool.generatePreview?.({ action: "invalid_action" })
    expect(unknownPreview).toContain("高危确认")
    expect(unknownPreview).toContain("world_studio.invalid_action")

    const emptyPreview = await tool.generatePreview?.({ data: "y".repeat(600) })
    expect(emptyPreview).toContain("高危确认")
    expect(emptyPreview).toContain("world_studio.(未知)")
    expect(emptyPreview!.length).toBeLessThan(520)
  })
})

describe("main-control-steward-world · 世界观与资产库", () => {
  it("inspect_world：蓝图缺失、按有效层（含缺失层键）读取与全量/无效层回退", async () => {
    const tool = createWorldStudioTool("/proj", "high_autonomy")

    hoisted.loadWorldBlueprint.mockResolvedValueOnce(null)
    const absent = JSON.parse(await tool.execute({ action: "inspect_world" })) as {
      ok: boolean
      present: boolean
      availableLayers: string[]
    }
    expect(absent.ok).toBe(true)
    expect(absent.present).toBe(false)
    expect(absent.availableLayers).toContain("axioms")

    const bp = createEmptyWorldBlueprint("东方修仙")
    bp.layers.axioms = ["灵气不可凭空再生"]
    delete bp.layers.factions
    hoisted.loadWorldBlueprint.mockResolvedValue(bp)

    const layerHit = JSON.parse(await tool.execute({ action: "inspect_world", layer: "axioms" })) as {
      present: boolean
      layer: string
      items: string[]
    }
    expect(layerHit.present).toBe(true)
    expect(layerHit.layer).toBe("axioms")
    expect(layerHit.items).toEqual(["灵气不可凭空再生"])

    const emptyLayerHit = JSON.parse(await tool.execute({ action: "inspect_world", layer: "factions" })) as {
      items: string[]
    }
    expect(emptyLayerHit.items).toEqual([])

    const fullBp = JSON.parse(await tool.execute({ action: "inspect_world" })) as {
      blueprint: WorldBlueprint
    }
    expect(fullBp.blueprint.worldType).toBe("东方修仙")

    const invalidLayerFallback = JSON.parse(
      await tool.execute({ action: "inspect_world", layer: "not_a_layer" }),
    ) as { blueprint?: WorldBlueprint }
    expect(invalidLayerFallback.blueprint?.worldType).toBe("东方修仙")
  })

  it("upsert_world_section：非法分层拦截、从空初始化、merge 去重合并与 replace 整份替换", async () => {
    const bump = vi.fn()
    const tool = createWorldStudioTool("/proj", "high_autonomy", { bumpDataVersion: bump })

    // 1. 非法分层直接报错且不落盘
    hoisted.loadWorldBlueprint.mockResolvedValueOnce(null)
    const badLayer = await tool.execute({ action: "upsert_world_section", layer: "unknown_layer", items: ["x"] })
    expect(badLayer).toContain("未知世界分层")
    expect(hoisted.saveWorldBlueprint).not.toHaveBeenCalled()

    // 2. 从 null 初始化（缺 worldType 走默认“未定题材”、items 含空白与非字符串、realityPolicy 非对象忽略、结构化列表在 undefined 基础 merge）
    hoisted.loadWorldBlueprint.mockResolvedValueOnce(null)
    const initOut = JSON.parse(
      await tool.execute({
        action: "upsert_world_section",
        layer: "axioms",
        items: ["  规则A ", "", 42, "规则A"],
        realityPolicy: null,
        axiomsStructured: [makeAxiom("ax-1", "因果律")],
        powerSystems: [makePowerSystem("ps-1", "灵修")],
        locations: [makeLocation("loc-1", "长安")],
        planes: [makePlane("pl-1", "秘境")],
      }),
    ) as { ok: boolean; mode: string; worldType: string }
    expect(initOut).toMatchObject({ ok: true, mode: "merge", worldType: "未定题材" })
    const savedInit = hoisted.saveWorldBlueprint.mock.lastCall?.[1]
    expect(savedInit?.layers.axioms).toEqual(["规则A"])
    expect(savedInit?.realityPolicy).toBeUndefined()
    expect(savedInit?.axiomsStructured).toHaveLength(1)
    expect(savedInit?.powerSystems).toHaveLength(1)
    expect(savedInit?.locations).toHaveLength(1)
    expect(savedInit?.planes).toHaveLength(1)

    // 3. 在既有蓝图上 merge（保留已有 worldType、覆盖同 id 并保留异 id、items 非数组回退空数组、目标层键原本缺失）
    const existing = createEmptyWorldBlueprint("蒸汽朋克")
    delete existing.layers.factions
    existing.axiomsStructured = [makeAxiom("ax-1", "旧规则"), makeAxiom("ax-2", "保留规则")]
    existing.powerSystems = [makePowerSystem("ps-1", "旧体系"), makePowerSystem("ps-2", "保留体系")]
    existing.locations = [makeLocation("loc-1", "旧城"), makeLocation("loc-2", "保留城")]
    existing.planes = [makePlane("pl-1", "旧界"), makePlane("pl-2", "保留界")]
    hoisted.loadWorldBlueprint.mockResolvedValueOnce(existing)

    const mergeOut = JSON.parse(
      await tool.execute({
        action: "upsert_world_section",
        layer: "factions",
        items: "not-an-array",
        realityPolicy: { mode: "fantasy", conflictPriority: "setting_first" },
        axiomsStructured: [makeAxiom("ax-1", "新规则")],
        powerSystems: [makePowerSystem("ps-1", "新体系")],
        locations: [makeLocation("loc-1", "新城")],
        planes: [makePlane("pl-1", "新界")],
      }),
    ) as { worldType: string }
    expect(mergeOut.worldType).toBe("蒸汽朋克")
    const savedMerged = hoisted.saveWorldBlueprint.mock.lastCall?.[1]
    expect(savedMerged?.layers.factions).toEqual([])
    expect(savedMerged?.realityPolicy).toEqual({ mode: "fantasy", conflictPriority: "setting_first" })
    expect(savedMerged?.axiomsStructured?.map((a) => `${a.id}:${a.title}`)).toEqual(["ax-2:保留规则", "ax-1:新规则"])
    expect(savedMerged?.powerSystems?.map((p) => `${p.id}:${p.name}`)).toEqual(["ps-2:保留体系", "ps-1:新体系"])
    expect(savedMerged?.locations?.map((l) => `${l.id}:${l.name}`)).toEqual(["loc-2:保留城", "loc-1:新城"])
    expect(savedMerged?.planes?.map((p) => `${p.id}:${p.name}`)).toEqual(["pl-2:保留界", "pl-1:新界"])

    // 4. replace 模式整份替换所有层与结构化数组
    hoisted.loadWorldBlueprint.mockResolvedValueOnce(existing)
    const replaceOut = JSON.parse(
      await tool.execute({
        action: "upsert_world_section",
        worldType: "克苏鲁奇幻",
        mode: "replace",
        layer: "axioms",
        items: ["仅留一条"],
        axiomsStructured: [makeAxiom("ax-new", "唯一公理")],
        powerSystems: [makePowerSystem("ps-new", "唯一体系")],
        locations: [makeLocation("loc-new", "唯一地点")],
        planes: [makePlane("pl-new", "唯一位面")],
      }),
    ) as { mode: string; worldType: string }
    expect(replaceOut).toMatchObject({ mode: "replace", worldType: "克苏鲁奇幻" })
    const savedReplaced = hoisted.saveWorldBlueprint.mock.lastCall?.[1]
    expect(savedReplaced?.layers.axioms).toEqual(["仅留一条"])
    expect(savedReplaced?.axiomsStructured).toHaveLength(1)
    expect(savedReplaced?.powerSystems).toHaveLength(1)
    expect(savedReplaced?.locations).toHaveLength(1)
    expect(savedReplaced?.planes).toHaveLength(1)

    // 5. 不传 layer 仅更新 worldType 亦可保存
    hoisted.loadWorldBlueprint.mockResolvedValueOnce(existing)
    const noLayerOut = JSON.parse(
      await tool.execute({ action: "upsert_world_section", worldType: "都市异能" }),
    ) as { ok: boolean; worldType: string }
    expect(noLayerOut).toMatchObject({ ok: true, worldType: "都市异能" })
    expect(bump).toHaveBeenCalledTimes(4)
  })

  it("list_knowledge_assets 与 migrate_relationship_library：覆盖单库存在/缺失、非法 libraryId、全库快照与关系库迁移", async () => {
    const bump = vi.fn()
    const tool = createWorldStudioTool("/proj", "high_autonomy", { bumpDataVersion: bump })

    expect(await tool.execute({ action: "list_knowledge_assets", libraryId: "bad_lib" })).toContain("未知资产库")

    // 单库存在且超 60 条截断
    const entries = Array.from({ length: 65 }, (_, i) => ({
      id: `ws-${i}`,
      name: `样例-${i}`,
      genre: "xianxia",
      summary: "摘要",
      tags: [],
    }))
    hoisted.loadAssetLibraryArtifact.mockResolvedValueOnce({
      libraryId: "world_sample",
      schemaVersion: "asset-library/1.0",
      generatorVersion: "1.0",
      generatedAt: "2026-12-12",
      entries: entries as unknown as LibraryArtifact["entries"],
      contentHash: "hash-1",
    })
    const singleHit = JSON.parse(
      await tool.execute({ action: "list_knowledge_assets", libraryId: "world_sample" }),
    ) as { present: boolean; entryCount: number; entries: unknown[] }
    expect(singleHit.present).toBe(true)
    expect(singleHit.entryCount).toBe(65)
    expect(singleHit.entries).toHaveLength(60)

    // 单库不存在
    hoisted.loadAssetLibraryArtifact.mockResolvedValueOnce(null)
    const singleMiss = JSON.parse(
      await tool.execute({ action: "list_knowledge_assets", libraryId: "title_seed" }),
    ) as { present: boolean; entryCount: number; entries: unknown[] }
    expect(singleMiss).toEqual({
      ok: true,
      libraryId: "title_seed",
      present: false,
      entryCount: 0,
      entries: [],
    })

    // 未传 libraryId 返回全部快照
    hoisted.loadAllAssetLibrarySnapshots.mockResolvedValueOnce([
      {
        libraryId: "relationship_edge",
        present: true,
        entryCount: 3,
        contentHash: "abc",
        schemaVersion: "asset-library/1.0",
        conserved: true,
        health: null,
      },
    ])
    const allSnaps = JSON.parse(await tool.execute({ action: "list_knowledge_assets" })) as {
      libraries: AssetLibrarySnapshot[]
    }
    expect(allSnaps.libraries).toHaveLength(1)

    // 迁移关系库
    hoisted.migrateRelationshipLibrary.mockResolvedValueOnce({
      status: "written",
      path: "/proj/.novel/asset-library/relationship_edge.json",
      entryCount: 4,
      existingHash: null,
      derivedHash: "hash-rel",
    })
    const migOut = JSON.parse(await tool.execute({ action: "migrate_relationship_library" })) as {
      ok: boolean
      migration: RelationshipMigrationResult
    }
    expect(migOut.ok).toBe(true)
    expect(migOut.migration.status).toBe("written")
    expect(bump).toHaveBeenCalledTimes(1)
  })
})

describe("main-control-steward-world · 正典图谱（canonEditor/graph）", () => {
  it("inspect_canon_graph：混合检索、按实体/全量查边以及下游异常时的优雅降级", async () => {
    const tool = createWorldStudioTool("/proj", "high_autonomy")

    // 1. query 混合检索正常路径（含非空漂移轨迹）
    hoisted.getCanonRevision.mockResolvedValueOnce(12)
    hoisted.loadDivergenceTrace.mockResolvedValueOnce('{"drift":true}')
    hoisted.searchCanonHybrid.mockResolvedValueOnce([
      { id: "hit-1", kind: "entity", entityType: "character", title: "林舟", snippet: "青云弟子", score: 0.9 },
    ])
    const searchRes = JSON.parse(
      await tool.execute({ action: "inspect_canon_graph", query: "林舟" }),
    ) as { revision: number; hitCount: number; hasDivergenceTrace: boolean }
    expect(searchRes).toMatchObject({ revision: 12, hitCount: 1, hasDivergenceTrace: true })

    // 2. query 混合检索全链路异常降级
    hoisted.getCanonRevision.mockRejectedValueOnce(new Error("no ipc"))
    hoisted.loadDivergenceTrace.mockRejectedValueOnce(new Error("missing trace"))
    hoisted.searchCanonHybrid.mockRejectedValueOnce(new Error("search down"))
    const searchFallback = JSON.parse(
      await tool.execute({ action: "inspect_canon_graph", query: "秘境" }),
    ) as { revision: number; hitCount: number; hits: unknown[]; hasDivergenceTrace: boolean }
    expect(searchFallback).toMatchObject({
      revision: 0,
      hitCount: 0,
      hits: [],
      hasDivergenceTrace: false,
    })

    // 3. 无 query 且指定 entityName
    hoisted.getCanonRevision.mockResolvedValueOnce(5)
    hoisted.loadDivergenceTrace.mockResolvedValueOnce("   ")
    hoisted.queryCanonEdges.mockResolvedValueOnce([
      {
        id: "e1",
        subject: "林舟",
        predicate: "师承",
        object: "青云长老",
      } as unknown as CanonFact,
    ])
    const byEntity = JSON.parse(
      await tool.execute({ action: "inspect_canon_graph", entityName: "林舟" }),
    ) as { edgeCount: number; hasDivergenceTrace: boolean }
    expect(byEntity).toMatchObject({ edgeCount: 1, hasDivergenceTrace: false })
    expect(hoisted.queryCanonEdges).toHaveBeenLastCalledWith("/proj", { subject: "林舟", limit: 50 })

    // 4. 无 query 无 entityName 且查边异常降级
    hoisted.getCanonRevision.mockResolvedValueOnce(6)
    hoisted.loadDivergenceTrace.mockResolvedValueOnce("")
    hoisted.queryCanonEdges.mockRejectedValueOnce(new Error("edges failed"))
    const edgesFallback = JSON.parse(await tool.execute({ action: "inspect_canon_graph" })) as {
      edgeCount: number
      edges: unknown[]
    }
    expect(edgesFallback).toMatchObject({ edgeCount: 0, edges: [] })
    expect(hoisted.queryCanonEdges).toHaveBeenLastCalledWith("/proj", { limit: 50 })
  })

  it("upsert_canon_fact：校验必填名、最简默认与完整别名字段组合", async () => {
    const bump = vi.fn()
    const tool = createWorldStudioTool("D:\\Books\\Demo", "standard", { bumpDataVersion: bump })

    expect(await tool.execute({ action: "upsert_canon_fact" })).toContain("非空的 entityName（或 name）")

    const mockResp: CanonUpsertEntitiesResponse = {
      upserted: 1,
      revision: 10,
    } as unknown as CanonUpsertEntitiesResponse
    hoisted.canonUpsertEntities.mockResolvedValue(mockResp)

    // 最简路径（使用 name 别名，无 kind/summary/aliases/chapterNumber/entityId）
    const minOut = JSON.parse(
      await tool.execute({ action: "upsert_canon_fact", name: "玄天宗" }),
    ) as { ok: boolean; entityName: string; kind: string }
    expect(minOut).toMatchObject({ ok: true, entityName: "玄天宗", kind: "concept" })
    expect(hoisted.canonUpsertEntities).toHaveBeenLastCalledWith("D:/Books/Demo", [
      {
        id: "concept:玄天宗",
        type: "concept",
        canonical_name: "玄天宗",
        first_seen_chapter: 1,
      },
    ])

    // 完整字段（含浮点章号与自定义 entityId、aliases、summary）
    await tool.execute({
      action: "upsert_canon_fact",
      entityName: "太虚镜",
      entityKind: "item",
      entityId: "item:taixu",
      summary: "上古神器",
      aliases: ["古镜", "  "],
      chapterNumber: 7.9,
    })
    expect(hoisted.canonUpsertEntities).toHaveBeenLastCalledWith("D:/Books/Demo", [
      {
        id: "item:taixu",
        type: "item",
        canonical_name: "太虚镜",
        first_seen_chapter: 7,
        craft_meta: { summary: "上古神器", aliases: ["古镜"] },
      },
    ])

    // 兼容别名 kind / fact 以及 chapterNumber <= 0 钳制为 1
    await tool.execute({
      action: "upsert_canon_fact",
      name: "北境",
      kind: "location",
      fact: "终年积雪",
      chapterNumber: 0,
    })
    expect(hoisted.canonUpsertEntities).toHaveBeenLastCalledWith("D:/Books/Demo", [
      {
        id: "location:北境",
        type: "location",
        canonical_name: "北境",
        first_seen_chapter: 1,
        craft_meta: { summary: "终年积雪" },
      },
    ])
    expect(bump).toHaveBeenCalledTimes(3)
  })
})

describe("main-control-steward-world · 资料源、题材目录与题材设置", () => {
  it("list_sources：规整路径、截断 80 条、保留非前缀路径并容忍子目录读取失败", async () => {
    const tool = createWorldStudioTool("D:\\Novel\\Book\\", "high_autonomy")

    const manyFiles: FileNode[] = Array.from({ length: 82 }, (_, i) => ({
      name: `f${i}.md`,
      path: `D:\\Novel\\Book\\sources\\f${i}.md`,
      is_dir: false,
    }))
    hoisted.listDirectory
      .mockResolvedValueOnce(manyFiles)
      .mockRejectedValueOnce(new Error("wiki/entities missing"))
      .mockResolvedValueOnce([
        { name: "ext.md", path: "E:\\External\\ext.md", is_dir: false },
      ])

    const out = JSON.parse(await tool.execute({ action: "list_sources" })) as {
      ok: boolean
      projectPath: string
      directories: Record<string, string[]>
    }
    expect(out.ok).toBe(true)
    expect(out.projectPath).toBe("D:/Novel/Book")
    expect(out.directories.sources).toHaveLength(80)
    expect(out.directories.sources?.[0]).toBe("sources/f0.md")
    expect(out.directories["wiki/entities"]).toEqual([])
    expect(out.directories["wiki/outlines"]).toEqual(["E:/External/ext.md"])
  })

  it("#170.2: list_sources 递归展平子目录，暴露 sources/clipped/*.md 剪藏文件", async () => {
    const tool = createWorldStudioTool("D:/Novel/Book", "high_autonomy")
    hoisted.listDirectory
      .mockResolvedValueOnce([
        {
          name: "clipped",
          path: "D:/Novel/Book/sources/clipped",
          is_dir: true,
          children: [
            {
              name: "2026-article.md",
              path: "D:/Novel/Book/sources/clipped/2026-article.md",
              is_dir: false,
            },
          ],
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])

    const out = JSON.parse(await tool.execute({ action: "list_sources" })) as {
      ok: boolean
      directories: Record<string, string[]>
    }
    expect(out.ok).toBe(true)
    expect(out.directories.sources).toEqual(["sources/clipped/2026-article.md"])
  })

  it("read_source_file：沙箱边界校验（相对/POSIX/Windows 绝对路径、越界拦截、非法项目路径与 7500 字截断）", async () => {
    const posixTool = createWorldStudioTool("/proj", "high_autonomy")

    expect(await posixTool.execute({ action: "read_source_file" })).toContain("非空 filePath")

    // 项目路径无效（normalizeLexicalPath 返回 null）
    const badProjectTool = createWorldStudioTool("C:relative-invalid", "high_autonomy")
    expect(
      await badProjectTool.execute({ action: "read_source_file", filePath: "sources/a.md" }),
    ).toBe("错误：项目路径无效。")

    // 越界路径（相对穿越、绝对越界、含控制字符导致 resolved=null）均被拒绝且不调用 readFile
    expect(
      await posixTool.execute({ action: "read_source_file", filePath: "../secret.txt" }),
    ).toContain("超出当前项目目录边界")
    expect(
      await posixTool.execute({ action: "read_source_file", filePath: "/etc/passwd" }),
    ).toContain("超出当前项目目录边界")
    expect(
      await posixTool.execute({ action: "read_source_file", filePath: "sources/\x00bad.md" }),
    ).toContain("超出当前项目目录边界")
    expect(hoisted.readFile).not.toHaveBeenCalled()

    // 相对路径短文本
    hoisted.readFile.mockResolvedValueOnce("正文设定摘要")
    const shortRes = JSON.parse(
      await posixTool.execute({ action: "read_source_file", filePath: "sources/note.md" }),
    ) as { ok: boolean; filePath: string; chars: number; content: string; truncated: boolean }
    expect(shortRes).toEqual({
      ok: true,
      filePath: "/proj/sources/note.md",
      chars: 6,
      content: "正文设定摘要",
      truncated: false,
    })

    // POSIX 绝对路径超长文本截断
    hoisted.readFile.mockResolvedValueOnce("A".repeat(8000))
    const longRes = JSON.parse(
      await posixTool.execute({ action: "read_source_file", filePath: "/proj/sources/long.md" }),
    ) as { chars: number; content: string; truncated: boolean }
    expect(longRes.chars).toBe(8000)
    expect(longRes.content).toHaveLength(7500)
    expect(longRes.truncated).toBe(true)

    // Windows 绝对路径项目内读取
    const winTool = createWorldStudioTool("D:\\Books\\MyBook", "high_autonomy")
    hoisted.readFile.mockResolvedValueOnce("win-content")
    const winRes = JSON.parse(
      await winTool.execute({ action: "read_source_file", filePath: "D:\\Books\\MyBook\\sources\\w.md" }),
    ) as { ok: boolean; filePath: string; content: string }
    expect(winRes).toMatchObject({
      ok: true,
      filePath: "D:/Books/MyBook/sources/w.md",
      content: "win-content",
    })
  })

  it("list_genres_and_modes 与 set_project_genre：目录输出、空值校验、store 项目回退与 dataVersion 刷新", async () => {
    const tool = createWorldStudioTool("/fallback-proj", "high_autonomy")

    const catalog = JSON.parse(await tool.execute({ action: "list_genres_and_modes" })) as {
      ok: boolean
      outlineGenreCodes: string[]
      webNovelGenres: string[]
      genreBaselineCount: number
      channels: Array<{ key: string; label: string; mainGenres: Array<{ key: string; label: string }> }>
    }
    expect(catalog.ok).toBe(true)
    expect(catalog.outlineGenreCodes).toContain("xianxia")
    expect(catalog.webNovelGenres.length).toBeGreaterThan(0)
    expect(catalog.genreBaselineCount).toBeGreaterThan(0)
    expect(catalog.channels.map((c) => c.key)).toEqual(["male", "female"])
    expect(catalog.channels[0]?.mainGenres.length).toBeGreaterThan(0)

    // set_project_genre 空值校验
    expect(await tool.execute({ action: "set_project_genre" })).toContain("非空 genre")

    // store 中存在 project
    hoisted.persistNovelConfigPatch.mockResolvedValueOnce({
      next: { ...DEFAULT_NOVEL_CONFIG, genre: "xianxia" },
    })
    const setRes1 = JSON.parse(
      await tool.execute({ action: "set_project_genre", genre: " xianxia " }),
    ) as { ok: boolean; genre: string }
    expect(setRes1).toEqual({ ok: true, genre: "xianxia" })
    expect(hoisted.persistNovelConfigPatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        patch: { genre: "xianxia" },
        projectId: "proj-1",
        projectPath: "/store-proj",
        apply: hoisted.storeSetNovelConfig,
      }),
    )
    expect(hoisted.storeBumpDataVersion).toHaveBeenCalledTimes(1)

    // store.project 为 null 时回退到工厂入参 projectPath
    hoisted.getWikiStorePort.mockReturnValueOnce({
      getState: () => ({
        project: null,
        novelConfig: { ...DEFAULT_NOVEL_CONFIG },
        setNovelConfig: hoisted.storeSetNovelConfig,
        bumpDataVersion: hoisted.storeBumpDataVersion,
      }),
    })
    hoisted.persistNovelConfigPatch.mockResolvedValueOnce({
      next: { ...DEFAULT_NOVEL_CONFIG, genre: "scifi" },
    })
    const setRes2 = JSON.parse(await tool.execute({ action: "set_project_genre", genre: "scifi" })) as {
      ok: boolean
      genre: string
    }
    expect(setRes2).toEqual({ ok: true, genre: "scifi" })
    expect(hoisted.persistNovelConfigPatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        patch: { genre: "scifi" },
        projectId: undefined,
        projectPath: "/fallback-proj",
      }),
    )
  })
})

describe("main-control-steward-world · 未知 action 与异常捕获", () => {
  it("未知/空 action 返回中文错误，底层异常（Error 与非 Error）被统一捕获且 host-port 异常不阻断", async () => {
    const tool = createWorldStudioTool("/proj", "high_autonomy")

    expect(await tool.execute({ action: "no_such_action" })).toBe("错误：world_studio 不支持的 action「no_such_action」。")
    expect(await tool.execute({})).toBe("错误：world_studio 不支持的 action「(空)」。")
    expect(await tool.execute({ action: "  " })).toBe("错误：world_studio 不支持的 action「(空)」。")

    hoisted.loadWorldBlueprint.mockRejectedValueOnce(new Error("蓝图 JSON 损坏"))
    expect(await tool.execute({ action: "inspect_world" })).toBe("错误：world_studio 执行失败 - 蓝图 JSON 损坏")

    hoisted.migrateRelationshipLibrary.mockRejectedValueOnce("unexpected-string-error")
    expect(await tool.execute({ action: "migrate_relationship_library" })).toBe(
      "错误：world_studio 执行失败 - unexpected-string-error",
    )

    // 未传 deps 且 host-port 抛错时，tryBumpDataVersion 仅告警跳过
    hoisted.getWikiStorePort.mockImplementationOnce(() => {
      throw new Error("store port unavailable")
    })
    hoisted.migrateRelationshipLibrary.mockResolvedValueOnce({
      status: "noop",
      path: "/proj/.novel/asset-library/relationship_edge.json",
      entryCount: 0,
      existingHash: "h1",
      derivedHash: "h1",
    })
    const okRes = JSON.parse(await tool.execute({ action: "migrate_relationship_library" })) as { ok: boolean }
    expect(okRes.ok).toBe(true)
  })
})
