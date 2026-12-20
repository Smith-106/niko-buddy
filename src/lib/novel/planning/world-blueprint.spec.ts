import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createEmptyWorldBlueprint,
  deriveAndSaveWorldBlueprint,
  deriveWorldBlueprint,
  extractBlueprintKnownLocations,
  loadWorldBlueprint,
  loadWorldBlueprintReadOnly,
  mergeWorldBlueprintPatch,
  normalizeWorldBlueprint,
  REQUIRED_WORLD_LAYERS,
  saveWorldBlueprint,
  validateWorldBlueprint,
  worldBlueprintConstitutionToPromptFragment,
  worldBlueprintToPromptFragment,
  worldEntryMetaKey,
  WORLD_LAYERS,
  type WorldBlueprint,
} from "./world-blueprint"
import { SUBDIR_TO_LAYER_TEST_EXPORT } from "./world-blueprint"
import { listEntityFiles } from "../canon/entity-subdir-resolver"

const mem = vi.hoisted(() => ({ files: new Map<string, string>() }))

vi.mock("@/commands/fs", () => ({
  fileExists: vi.fn(async (path: string) => mem.files.has(path)),
  readFile: vi.fn(async (path: string) => {
    const found = mem.files.get(path)
    if (found === undefined) throw new Error(`ENOENT ${path}`)
    return found
  }),
  writeFile: vi.fn(async (path: string, contents: string) => {
    mem.files.set(path, contents)
  }),
  writeFileAtomic: vi.fn(async (path: string, contents: string) => {
    mem.files.set(path, contents)
  }),
  createDirectory: vi.fn(async () => {}),
  listDirectory: vi.fn(async () => []),
}))

vi.mock("../canon/entity-subdir-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/entity-subdir-resolver")>()
  return { ...actual, listEntityFiles: vi.fn(async () => []) }
})

const mockListEntityFiles = vi.mocked(listEntityFiles)

function completeBlueprint(): WorldBlueprint {
  return {
    version: "1.0",
    worldType: "东方玄幻",
    layers: {
      axioms: ["灵气即资源", "境界决定话语权"],
      background: ["三千年前天倾之战后"],
      geography: ["九州大陆", "北境冰原"],
      cultures: ["中原儒家礼法", "草原部落武统"],
      conflicts: ["正魔两道千年积怨"],
      magicSystem: ["炼气→筑基→金丹"],
      races: ["人族", "妖族"],
    },
    crossRefs: [{ from: "magicSystem", to: "races", term: "人族" }],
  }
}

describe("world-blueprint（吸收自 ANWA services/world 分层结构模式）", () => {
  it("13 层常量与必填层声明", () => {
    expect(WORLD_LAYERS).toHaveLength(13)
    expect(REQUIRED_WORLD_LAYERS).toEqual(["axioms", "background", "geography", "cultures", "conflicts"])
  })

  it("完备蓝图 → complete 无 error", () => {
    const result = validateWorldBlueprint(completeBlueprint())
    expect(result.verdict).toBe("complete")
    expect(result.findings).toEqual([])
  })

  it("缺必填层 → error → incomplete（逐层报缺失）", () => {
    const bp = createEmptyWorldBlueprint("东方玄幻")
    const result = validateWorldBlueprint(bp)
    expect(result.verdict).toBe("incomplete")
    expect(result.findings).toHaveLength(REQUIRED_WORLD_LAYERS.length)
    expect(result.findings.every((f) => f.code === "missing_layer" && f.severity === "error")).toBe(true)
  })

  it("可选层为空合法（稀疏骨架不报错）", () => {
    const bp = completeBlueprint()
    const result = validateWorldBlueprint(bp)
    expect(result.findings.filter((f) => f.layer === "technology")).toHaveLength(0)
  })

  it("悬空交叉引用 → warn 不构成 incomplete", () => {
    const bp = completeBlueprint()
    bp.crossRefs = [{ from: "magicSystem", to: "races", term: "龙族" }]
    const result = validateWorldBlueprint(bp)
    expect(result.findings[0].code).toBe("dangling_cross_ref")
    expect(result.findings[0].severity).toBe("warn")
    expect(result.verdict).toBe("complete")
  })

  it("worldBlueprintToPromptFragment 渲染非空层且层序确定；空蓝图返回空串", () => {
    const frag = worldBlueprintToPromptFragment(completeBlueprint())
    expect(frag).toContain("# 世界观骨架（东方玄幻）")
    expect(frag.indexOf("### axioms")).toBeLessThan(frag.indexOf("### conflicts"))
    expect(worldBlueprintToPromptFragment(createEmptyWorldBlueprint("x"))).toBe("")
  })

  it("确定性：同输入双跑全等", () => {
    expect(JSON.stringify(validateWorldBlueprint(completeBlueprint()))).toBe(
      JSON.stringify(validateWorldBlueprint(completeBlueprint())),
    )
  })

  it("MIG-002: subtype→layer 映射保守——实体子目录正确落骨架层", () => {
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.locations).toBe("geography")
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.organizations).toBe("factions")
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.items).toBe("technology")
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.events).toBe("conflicts")
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.characters).toBe("cultures")
    // 全部映射目标是合法 WORLD_LAYERS 成员
    for (const layer of Object.values(SUBDIR_TO_LAYER_TEST_EXPORT)) {
      expect(WORLD_LAYERS).toContain(layer)
    }
  })
})

describe("world-blueprint · 持久化与推导（MIG-001/MIG-002 增补）", () => {
  beforeEach(() => {
    mem.files.clear()
    mockListEntityFiles.mockReset()
    mockListEntityFiles.mockResolvedValue([])
  })

  it("save→load 往返一致（.novel 原子 store）", async () => {
    const bp = completeBlueprint()
    await saveWorldBlueprint("proj", bp)
    const keys = [...mem.files.keys()].filter((k) => k.endsWith("world-blueprint.json"))
    expect(keys).toHaveLength(1)
    expect(keys[0]).toContain(".novel/")
    const loaded = await loadWorldBlueprint("proj")
    expect(loaded).toEqual(bp)
  })

  it("load 未写过 → null（缺失降级，不抛错）", async () => {
    await expect(loadWorldBlueprint("empty-proj")).resolves.toBeNull()
  })

  it("load 损坏 JSON → fail-closed 抛错（DEF-W2-003，阻止 RMW 覆写擦除）", async () => {
    mem.files.set("proj/.novel/world-blueprint.json", "{截断")
    await expect(loadWorldBlueprint("proj")).rejects.toThrow(/Failed to parse world-blueprint\.json/)
  })

  it("load 未知新版本 → fail-closed 抛错（DEF-W2-003）", async () => {
    mem.files.set("proj/.novel/world-blueprint.json", JSON.stringify({ fileVersion: 999, layers: {} }))
    await expect(loadWorldBlueprint("proj")).rejects.toThrow(/fileVersion 999/)
  })

  it("derive 按子目录聚类并排序；未知子目录/顶层散装跳过", async () => {
    mockListEntityFiles.mockResolvedValue([
      { name: "长安城", path: "wiki/entities/locations/长安城.md" },
      { name: "边城", path: "wiki/entities/locations/边城.md" },
      { name: "主角", path: "wiki/entities/characters/主角.md" },
      { name: "大战", path: "wiki/entities/events/大战.md" },
      { name: "散装", path: "wiki/entities/散装.md" },
      { name: "禁咒", path: "wiki/entities/spells/禁咒.md" },
    ])
    const bp = await deriveWorldBlueprint("proj", "东方玄幻")
    expect(bp.version).toBe("1.0")
    expect(bp.worldType).toBe("东方玄幻")
    // 同层多实体按名排序
    expect(bp.layers.geography).toEqual(["边城", "长安城"])
    expect(bp.layers.cultures).toEqual(["主角"])
    expect(bp.layers.conflicts).toEqual(["大战"])
    // 顶层散装与未映射子目录不产生层
    expect(bp.layers.technology).toBeUndefined()
    expect(mockListEntityFiles).toHaveBeenCalledWith("proj")
  })

  it("derive 缺省 worldType 为 fantasy；尾部分隔符被剥离", async () => {
    const bp = await deriveWorldBlueprint("proj///")
    expect(bp.worldType).toBe("fantasy")
    expect(mockListEntityFiles).toHaveBeenCalledWith("proj")
  })

  it("derive 空实体 → 必填层置空数组优雅降级", async () => {
    mockListEntityFiles.mockResolvedValue([])
    const bp = await deriveWorldBlueprint("proj")
    for (const layer of REQUIRED_WORLD_LAYERS) {
      expect(bp.layers[layer]).toEqual([])
    }
    expect(validateWorldBlueprint(bp).verdict).toBe("incomplete")
  })

  it("derive 实体读取失败 → 空骨架不抛错", async () => {
    mockListEntityFiles.mockRejectedValue(new Error("boom"))
    const bp = await deriveWorldBlueprint("proj")
    expect(bp.layers).toEqual(
      Object.fromEntries(REQUIRED_WORLD_LAYERS.map((l) => [l, []])),
    )
  })

  it("deriveAndSave 推导并落盘，返回同一骨架", async () => {
    mockListEntityFiles.mockResolvedValue([
      { name: "长安城", path: "wiki/entities/locations/长安城.md" },
    ])
    const bp = await deriveAndSaveWorldBlueprint("proj", "东方玄幻")
    expect(bp.layers.geography).toEqual(["长安城"])
    const loaded = await loadWorldBlueprint("proj")
    expect(loaded).toEqual(bp)
  })

  it("TASK-002: SUBDIR_TO_LAYER 覆盖 axioms/background/history/magic/politics/races/religions/economy", () => {
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.rules).toBe("axioms")
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.axioms).toBe("axioms")
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.lore).toBe("background")
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.background).toBe("background")
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.world).toBe("background")
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.history).toBe("history")
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.magic).toBe("magicSystem")
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.politics).toBe("politics")
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.races).toBe("races")
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.religions).toBe("religions")
    expect(SUBDIR_TO_LAYER_TEST_EXPORT.economy).toBe("economy")
    for (const layer of Object.values(SUBDIR_TO_LAYER_TEST_EXPORT)) {
      expect(WORLD_LAYERS).toContain(layer)
    }
  })

  it("TASK-002: deriveWorldBlueprint 带 fillMissingRequired 确定性补齐 5 个必填层至 complete", async () => {
    mockListEntityFiles.mockResolvedValue([
      { name: "天道守恒", path: "wiki/entities/rules/天道守恒.md" },
      { name: "长安城", path: "wiki/entities/locations/长安城.md" },
    ])
    const bp = await deriveWorldBlueprint("proj", "东方玄幻", {
      idea: { title: "青云录", genre: "东方玄幻", coreConflict: "正魔决战" },
      fillMissingRequired: true,
    })
    expect(bp.layers.axioms).toEqual(["天道守恒"])
    expect(bp.layers.geography).toEqual(["长安城"])
    expect(bp.layers.background?.length).toBeGreaterThan(0)
    expect(bp.layers.cultures?.length).toBeGreaterThan(0)
    expect(bp.layers.conflicts?.[0]).toContain("正魔决战")
    expect(validateWorldBlueprint(bp).verdict).toBe("complete")
  })

  it("TASK-002: deriveAndSaveWorldBlueprint 带 seed 时保留磁盘既有层并补齐缺层", async () => {
    await saveWorldBlueprint("proj", {
      version: "1.0",
      worldType: "都市异能",
      layers: { axioms: ["身体租赁不可逆"], background: ["近未来租赁都市"] },
      crossRefs: [{ from: "axioms", to: "background", term: "近未来租赁都市" }],
    })
    const bp = await deriveAndSaveWorldBlueprint("proj", "都市异能", {
      idea: { title: "身体都是租的", genre: "都市异能", coreConflict: "赎身" },
      fillMissingRequired: true,
    })
    expect(bp.layers.axioms).toEqual(["身体租赁不可逆"])
    expect(bp.layers.background).toEqual(["近未来租赁都市"])
    expect(bp.crossRefs).toEqual([{ from: "axioms", to: "background", term: "近未来租赁都市" }])
    expect(validateWorldBlueprint(bp).verdict).toBe("complete")
  })

  it("TASK-002: mergeWorldBlueprintPatch 支持 merge/replace 且纯函数不修改入参", () => {
    const original = completeBlueprint()
    const merged = mergeWorldBlueprintPatch(original, {
      layers: { axioms: ["灵气即资源", "因果等价"], magicSystem: ["元婴"] },
      crossRefs: [{ from: "magicSystem", to: "races", term: "妖族" }],
    })
    expect(merged.layers.axioms).toEqual(["灵气即资源", "境界决定话语权", "因果等价"])
    expect(merged.layers.magicSystem).toEqual(["炼气→筑基→金丹", "元婴"])
    expect(merged.crossRefs).toHaveLength(2)
    expect(original.layers.axioms).toEqual(["灵气即资源", "境界决定话语权"])

    const replaced = mergeWorldBlueprintPatch(original, {
      mode: "replace",
      layers: { axioms: ["新公理"] },
    })
    expect(replaced.layers.axioms).toEqual(["新公理"])
    expect(replaced.layers.geography).toEqual(["九州大陆", "北境冰原"])
  })

  it("Wave P0: v1.1 宪法渲染（含生效章号）、分级条目预算、前缀交叉引用修复、合并保留与 fail-closed 只读加载", async () => {
    const bp: WorldBlueprint = {
      ...completeBlueprint(),
      layers: {
        ...completeBlueprint().layers,
        geography: ["九州大陆：中心平原", "北境冰原", "远古荒漠"],
      },
      crossRefs: [{ from: "axioms", to: "geography", term: "九州大陆" }],
      realityPolicy: { mode: "altered_history", conflictPriority: "setting_first", note: "晚唐改写" },
      axiomsStructured: [
        {
          id: "ax-no-gun",
          title: "无火器",
          statement: "严禁出现现代热武器",
          authority: "fiction_overrides_reality",
          enforcement: "hard_block",
          forbidTerms: ["手枪", "导弹"],
          lockedAtChapter: 5,
        },
        {
          id: "ax-broken",
          title: "空公理",
          statement: "",
          authority: "fiction_overrides_reality",
          enforcement: "hard_block",
          forbidTerms: [],
        },
      ],
      powerSystems: [
        {
          id: "ps-qi",
          name: "炼气体系",
          direction: "ascending",
          ranks: [
            { id: "r1", name: "炼气", order: 1, subLevels: 9 },
            { id: "r2", name: "筑基", order: 2 },
          ],
          costOrTaboo: "灵力透支反噬",
        },
        {
          id: "ps-empty",
          name: "空体系",
          direction: "ascending",
          ranks: [],
        },
      ],
      entryMeta: {
        [worldEntryMetaKey("geography", "九州大陆：中心平原")]: { tier: "core", summary: "王都所在", sourceChapter: 1 },
        [worldEntryMetaKey("geography", "远古荒漠")]: { tier: "background" },
      },
    }

    // 1. 宪法片段：未传 chapterNumber 时附 (第5章起生效) 供项目级不变前缀复用；传 chapterNumber=3 时过滤未生效规则
    const invariantConst = worldBlueprintConstitutionToPromptFragment(bp)
    expect(invariantConst).toContain("世界基调与宪法")
    expect(invariantConst).toContain("晚唐改写")
    expect(invariantConst).toContain("第5章起生效")
    expect(invariantConst).toContain("炼气(1-9) → 筑基")
    const ch3Const = worldBlueprintConstitutionToPromptFragment(bp, { chapterNumber: 3 })
    expect(ch3Const).not.toContain("无火器")
    const ch5Const = worldBlueprintConstitutionToPromptFragment(bp, { chapterNumber: 5 })
    expect(ch5Const).toContain("无火器")

    // 2. 分级渲染：core 带摘要、background 默认排除
    const layerFrag = worldBlueprintToPromptFragment(bp)
    expect(layerFrag).toContain("[核心] 九州大陆：中心平原 — 王都所在")
    expect(layerFrag).not.toContain("远古荒漠")

    // 3. 校验：前缀交叉引用（"九州大陆" 匹配 "九州大陆：中心平原"）不再误报悬空；非法公理与空体系出 warn
    const val = validateWorldBlueprint(bp)
    expect(val.findings.some((f) => f.code === "dangling_cross_ref")).toBe(false)
    expect(val.findings.some((f) => f.code === "invalid_axiom")).toBe(true)
    expect(val.findings.some((f) => f.code === "invalid_power_system")).toBe(true)

    // 4. mergeWorldBlueprintPatch 保留 v1.1 字段
    const patched = mergeWorldBlueprintPatch(bp, { layers: { geography: ["南海群岛"] } })
    expect(patched.realityPolicy?.mode).toBe("altered_history")
    expect(patched.axiomsStructured).toHaveLength(2)
    expect(patched.powerSystems).toHaveLength(2)
    expect(patched.entryMeta?.[worldEntryMetaKey("geography", "九州大陆：中心平原")]?.tier).toBe("core")

    // 5. loadWorldBlueprintReadOnly：ENOENT 静默返回 null，损坏 JSON fail-closed 返回 loadError
    const missing = await loadWorldBlueprintReadOnly("proj-missing")
    expect(missing).toEqual({ loaded: false, blueprint: null })
    mem.files.set("proj-bad/.novel/world-blueprint.json", "{broken json")
    const corrupt = await loadWorldBlueprintReadOnly("proj-bad", undefined, { failOnCorrupt: true })
    expect(corrupt.blueprint).toBeNull()
    expect(corrupt.loaded).toBe(false)
    expect(corrupt.loadError).toBeTruthy()
  })

  it("Wave P1: locations/planes 规范化、Prompt 片段渲染、旧蓝图零回归与已知地点汇总", () => {
    const legacy = completeBlueprint()
    const legacyLayerFrag = worldBlueprintToPromptFragment(legacy)
    const legacyConstFrag = worldBlueprintConstitutionToPromptFragment(legacy)

    // 1. normalizeWorldBlueprint 防御畸形输入并清理自指/悬空 parentId，且不改变合法旧蓝图的 Prompt 输出
    const normalizedLegacy = normalizeWorldBlueprint(legacy)
    expect(worldBlueprintToPromptFragment(normalizedLegacy)).toBe(legacyLayerFrag)
    expect(worldBlueprintConstitutionToPromptFragment(normalizedLegacy)).toBe(legacyConstFrag)

    const messy = normalizeWorldBlueprint({
      ...legacy,
      locations: [
        { id: "loc-a", name: "青州", parentId: "loc-a", regionType: "region", faction: "青云宗" },
        { id: "loc-b", name: "玄霜峰", parentId: "loc-a", regionType: "sect", travelNote: "三日马程" },
        { id: "loc-orphan", name: "断龙崖", parentId: "missing-id", regionType: "landmark" },
        { id: "loc-blank", name: "   ", regionType: "city" },
      ],
      planes: [
        { id: "pl-1", name: "太虚古境", entryCondition: "朔月阵启", timeRatio: "界内三日=外界一日", ruleOverride: "禁绝元婴威压" },
        { id: "pl-bad", name: "", ruleOverride: "无效" },
      ],
    })
    expect(messy.locations?.map((l) => [l.id, l.parentId])).toEqual([
      ["loc-a", undefined],
      ["loc-b", "loc-a"],
      ["loc-orphan", undefined],
    ])
    expect(messy.planes).toHaveLength(1)

    // 2. Prompt 片段正确渲染地点树（worldBlueprintToPromptFragment）与位面覆写（worldBlueprintConstitutionToPromptFragment）
    const enrichedFrag = worldBlueprintToPromptFragment(messy)
    expect(enrichedFrag).toContain("### locations")
    expect(enrichedFrag).toContain("青州")
    expect(enrichedFrag).toContain("青州 > 玄霜峰")
    expect(enrichedFrag).toContain("三日马程")
    const enrichedConst = worldBlueprintConstitutionToPromptFragment(messy)
    expect(enrichedConst).toContain("太虚古境")
    expect(enrichedConst).toContain("禁绝元婴威压")
    expect(enrichedConst).toContain("界内三日=外界一日")

    // 3. extractBlueprintKnownLocations 合并 layers.geography 与 locations 且去重
    const known = extractBlueprintKnownLocations(messy)
    expect(known).toEqual(expect.arrayContaining(["九州大陆", "北境冰原", "青州", "玄霜峰", "断龙崖"]))

    // 4. mergeWorldBlueprintPatch 保留并不可变合并 locations/planes，且自动断开多节点父子环（A -> B -> A）
    const merged = mergeWorldBlueprintPatch(messy, {
      locations: [
        { id: "loc-c", name: "南海群岛", regionType: "continent" },
        { id: "cyc-1", name: "环甲", parentId: "cyc-2", regionType: "region" },
        { id: "cyc-2", name: "环乙", parentId: "cyc-1", regionType: "region" },
      ],
    })
    expect(merged.locations?.some((l) => l.name === "南海群岛")).toBe(true)
    const cycNodes = (merged.locations ?? []).filter((l) => l.id === "cyc-1" || l.id === "cyc-2")
    expect(cycNodes).toHaveLength(2)
    // 至少断开环中一条 parentId，确保无环
    expect(cycNodes.some((l) => l.parentId === undefined)).toBe(true)
    expect(merged.planes).toHaveLength(1)
    expect(messy.locations?.some((l) => l.name === "南海群岛")).toBe(false)
  })
})
