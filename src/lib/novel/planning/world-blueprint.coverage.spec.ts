// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * world-blueprint.ts 全分支覆盖率专项测试（Node 环境）：
 * 覆盖结构校验、宪法与层级 Prompt 渲染、零拷贝/畸形数据规范化（含多节点环与位面清理）、
 * fail-closed 只读加载（BOM/坏根/字段类型错误/I/O 错误）、merge/replace 合并与推导落盘。
 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  REQUIRED_WORLD_LAYERS,
  createEmptyWorldBlueprint,
  deriveAndSaveWorldBlueprint,
  deriveWorldBlueprint,
  extractBlueprintKnownLocations,
  loadWorldBlueprint,
  loadWorldBlueprintReadOnly,
  mergeWorldBlueprintPatch,
  normalizeWorldBlueprint,
  saveWorldBlueprint,
  validateWorldBlueprint,
  worldBlueprintConstitutionToPromptFragment,
  worldBlueprintToPromptFragment,
  worldEntryMetaKey,
  type WorldBlueprint,
  type WorldLayer,
} from "./world-blueprint"
import { listEntityFiles } from "../canon/entity-subdir-resolver"

const mem = vi.hoisted(() => ({ files: new Map<string, string>() }))

vi.mock("@/commands/fs", () => ({
  fileExists: vi.fn(async (path: string) => mem.files.has(path)),
  readFile: vi.fn(async (path: string) => {
    const found = mem.files.get(path)
    if (found === undefined) throw new Error(`ENOENT: no such file ${path}`)
    return found
  }),
  writeFile: vi.fn(async (path: string, contents: string) => {
    mem.files.set(path, contents)
  }),
  writeFileAtomic: vi.fn(async (path: string, contents: string) => {
    mem.files.set(path, contents)
  }),
  createDirectory: vi.fn(async () => undefined),
  listDirectory: vi.fn(async () => []),
}))

vi.mock("../canon/entity-subdir-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/entity-subdir-resolver")>()
  return { ...actual, listEntityFiles: vi.fn(async () => []) }
})

const mockListEntityFiles = vi.mocked(listEntityFiles)

function validBaseBlueprint(overrides: Partial<WorldBlueprint> = {}): WorldBlueprint {
  return {
    version: "1.0",
    worldType: "仙侠",
    layers: {
      axioms: ["灵气守恒"],
      background: ["上古纪元"],
      geography: ["青州", "青石镇: 边陲小镇", "云海（仙境）", "断崖(禁地)", "南海 — 灵岛", "北漠 - 荒原"],
      cultures: ["宗门礼制"],
      conflicts: ["正魔纷争"],
    },
    crossRefs: [],
    ...overrides,
  }
}

describe("world-blueprint 校验、交叉引用前缀匹配与结构扩展告警", () => {
  it("缺必填层时逐层报 missing_layer 且 verdict 为 incomplete", () => {
    const empty = createEmptyWorldBlueprint("东方玄幻")
    const res = validateWorldBlueprint(empty)
    expect(res.verdict).toBe("incomplete")
    expect(res.findings.filter((f) => f.code === "missing_layer")).toHaveLength(REQUIRED_WORLD_LAYERS.length)
  })

  it("支持所有分隔符前缀匹配并拦截空词/缺失目标", () => {
    const bp = validBaseBlueprint({
      crossRefs: [
        { from: "axioms", to: "geography", term: "青石镇" },
        { from: "axioms", to: "geography", term: "云海" },
        { from: "axioms", to: "geography", term: "断崖" },
        { from: "axioms", to: "geography", term: "南海" },
        { from: "axioms", to: "geography", term: "北漠" },
        { from: "axioms", to: "geography", term: "   " },
        { from: "axioms", to: "factions", term: "不存在" },
      ],
    })
    const res = validateWorldBlueprint(bp)
    const dangling = res.findings.filter((f) => f.code === "dangling_cross_ref")
    expect(dangling).toHaveLength(2)
    expect(res.verdict).toBe("complete")
  })

  it("结构化扩展校验覆盖缺 id/statement 的公理、缺名/空阶梯/空境界名/重复境界 id 的力量体系", () => {
    const bp = validBaseBlueprint({
      axiomsStructured: [
        {
          id: "",
          title: "",
          statement: "有效陈述",
          authority: "fiction_overrides_reality",
          enforcement: "hard_block",
        },
        {
          id: "ax-empty",
          title: "",
          statement: "   ",
          layer: "magicSystem",
          authority: "reality_baseline",
          enforcement: "soft_warn",
        },
      ],
      powerSystems: [
        { id: "", name: "", direction: "ascending", ranks: [] },
        { id: "ps-non-arr", name: "坏体系", direction: "ascending", ranks: null as unknown as [] },
        {
          id: "ps-dup",
          name: "重名体系",
          direction: "ascending",
          ranks: [
            { id: "", name: "  ", order: 1 },
            { id: "r1", name: "炼气", order: 2 },
            { id: "r1", name: "筑基", order: 3 },
          ],
        },
      ],
    })
    const res = validateWorldBlueprint(bp)
    const invalidAxioms = res.findings.filter((f) => f.code === "invalid_axiom")
    expect(invalidAxioms).toHaveLength(2)
    expect(invalidAxioms[0]?.message).toContain("未命名")
    expect(invalidAxioms[1]?.layer).toBe("magicSystem")

    const invalidPower = res.findings.filter((f) => f.code === "invalid_power_system")
    expect(invalidPower).toHaveLength(4)
    expect(invalidPower[0]?.message).toContain("未命名")
    expect(invalidPower[2]?.message).toContain("空")
  })
})

describe("world-blueprint Prompt 渲染与已知地点提取", () => {
  it("worldBlueprintConstitutionToPromptFragment 覆盖空入参、全基调/优先级、排序/章号过滤、升降序力量阶梯与位面", () => {
    expect(worldBlueprintConstitutionToPromptFragment(null)).toBe("")
    expect(worldBlueprintConstitutionToPromptFragment(undefined)).toBe("")
    expect(worldBlueprintConstitutionToPromptFragment(validBaseBlueprint())).toBe("")

    const bp = validBaseBlueprint({
      realityPolicy: { mode: "historical", conflictPriority: "history_first", note: "严格考据" },
      axiomsStructured: [
        {
          id: "a-prompt",
          title: "",
          statement: "纯提示规则",
          authority: "reality_baseline",
          enforcement: "prompt_only",
        },
        {
          id: "a-blank",
          title: "空",
          statement: "   ",
          authority: "reality_baseline",
          enforcement: "hard_block",
        },
        {
          id: "a-soft",
          title: "软规则",
          statement: "谨慎跨洲",
          authority: "fiction_overrides_reality",
          enforcement: "soft_warn",
          forbidTerms: ["瞬移", "  "],
          lockedAtChapter: 10,
        },
        {
          id: "a-hard",
          title: "硬规则",
          statement: "无热武器",
          authority: "fiction_overrides_reality",
          enforcement: "hard_block",
          forbidTerms: ["火枪"],
        },
      ],
      powerSystems: [
        { id: "ps-skip", name: "  ", direction: "ascending", ranks: [{ id: "r", name: "一", order: 1 }] },
        {
          id: "ps-asc",
          name: "炼气道",
          direction: "ascending",
          costOrTaboo: "逆练走火入魔",
          ranks: [
            { id: "r2", name: "筑基", order: 2 },
            { id: "r1", name: "炼气", order: 1, subLevels: 9 },
          ],
        },
        {
          id: "ps-desc",
          name: "非凡序列",
          direction: "descending",
          ranks: [
            { id: "s8", name: "序列8", order: 2, subLevels: 1 },
            { id: "s9", name: "序列9", order: 3, subLevels: 3 },
          ],
        },
      ],
      planes: [
        { id: "pl-skip", name: "空规则", ruleOverride: "  " },
        { id: "pl-min", name: "灵境", ruleOverride: "灵气倍增" },
        {
          id: "pl-full",
          name: "太虚",
          entryCondition: "满月",
          timeRatio: "3:1",
          ruleOverride: "禁元婴",
          riskNote: "神识反噬",
        },
      ],
    })

    const invariant = worldBlueprintConstitutionToPromptFragment(bp)
    // hard_block 排在 soft_warn 之前，soft_warn 排在 prompt_only 之前
    expect(invariant.indexOf("硬规则")).toBeLessThan(invariant.indexOf("软规则"))
    expect(invariant.indexOf("软规则")).toBeLessThan(invariant.indexOf("纯提示规则"))
    expect(invariant).toContain("历史写实")
    expect(invariant).toContain("史实/常识优先")
    expect(invariant).toContain("第10章起生效")
    expect(invariant).toContain("非凡序列（降序）")
    expect(invariant).toContain("序列9(1-3) → 序列8")
    expect(invariant).toContain("位面/秘境【灵境】：灵气倍增")
    expect(invariant).toContain("准入：满月；时间流速：3:1；风险：神识反噬")

    // 指定 chapterNumber=5 过滤未生效的 lockedAtChapter=10 规则；chapterNumber=12 生效且不附 "(第10章起生效)"
    const ch5 = worldBlueprintConstitutionToPromptFragment(bp, { chapterNumber: 5 })
    expect(ch5).not.toContain("软规则")
    const ch12 = worldBlueprintConstitutionToPromptFragment(bp, { chapterNumber: 12 })
    expect(ch12).toContain("软规则")
    expect(ch12).not.toContain("第10章起生效")
    expect(ch12).toContain("严格考据")
    expect(ch12).toContain("炼气道（升序）")
    expect(ch12).toContain("逆练走火入魔")
    // 无 note 的 realityPolicy 渲染分支
    const noNote = worldBlueprintConstitutionToPromptFragment({
      ...validBaseBlueprint(),
      realityPolicy: { mode: "fantasy", conflictPriority: "setting_first" },
    })
    expect(noNote).toContain("架空幻想")
    expect(noNote).not.toContain("说明：")
  })

  it("worldBlueprintToPromptFragment 覆盖 includeBackground、全 background 层裁剪、排序与地点详情渲染", () => {
    const bp = validBaseBlueprint({
      layers: {
        axioms: ["隐性公理"],
        geography: ["普通镇", "背景荒原", "核心王都", "另一普通镇"],
      },
      entryMeta: {
        [worldEntryMetaKey("axioms", "隐性公理")]: { tier: "background" },
        [worldEntryMetaKey("geography", "背景荒原")]: { tier: "background", summary: "远古废墟" },
        [worldEntryMetaKey("geography", "核心王都")]: { tier: "core", summary: "皇权中心" },
      },
      locations: [
        { id: "loc-1", name: "青州", faction: "青云宗", travelNote: "三日", climateOrFeature: "多雨" },
        { id: "loc-2", name: "玄霜峰", parentId: "loc-1" },
        { id: "loc-3", name: "   " },
      ],
    })

    // 默认排除 background，导致 axioms 整层跳过；core 排在 common 之前
    const defaultFrag = worldBlueprintToPromptFragment(bp)
    expect(defaultFrag).not.toContain("### axioms")
    expect(defaultFrag).not.toContain("背景荒原")
    expect(defaultFrag.indexOf("[核心] 核心王都 — 皇权中心")).toBeLessThan(defaultFrag.indexOf("- 普通镇"))
    expect(defaultFrag).toContain("- 青州（归属：青云宗；路程：三日；多雨）")
    expect(defaultFrag).toContain("- 青州 > 玄霜峰")

    // includeBackground=true 包含 background 层与条目
    const fullFrag = worldBlueprintToPromptFragment(bp, { includeBackground: true })
    expect(fullFrag).toContain("### axioms")
    expect(fullFrag).toContain("背景荒原 — 远古废墟")

    // 仅含 locations、无 layers 也能输出片段；无 entryMeta 走快路径；全空蓝图返回空串
    expect(worldBlueprintToPromptFragment(createEmptyWorldBlueprint("玄幻"))).toBe("")
    expect(worldBlueprintToPromptFragment(validBaseBlueprint())).toContain("### axioms\n- 灵气守恒")
    const locOnly = worldBlueprintToPromptFragment({
      version: "1.0",
      worldType: "玄幻",
      layers: {},
      locations: [{ id: "l1", name: "孤岛" }],
    })
    expect(locOnly).toContain("### locations")
    expect(locOnly).toContain("- 孤岛")
  })

  it("extractBlueprintKnownLocations 覆盖 null、非法字段、去重保序", () => {
    expect(extractBlueprintKnownLocations(null)).toEqual([])
    expect(extractBlueprintKnownLocations(undefined)).toEqual([])
    const bp = {
      version: "1.0",
      worldType: "x",
      layers: { geography: ["青州", "  ", "云海", 123 as unknown as string] },
      locations: [
        { id: "l1", name: " 青州 " },
        { id: "l2", name: "" },
        { id: "l3", name: "玄霜峰" },
      ],
    } as WorldBlueprint
    expect(extractBlueprintKnownLocations(bp)).toEqual(["青州", "玄霜峰", "云海"])
  })
})

describe("normalizeWorldBlueprint 零拷贝与全量清洗/破环测试", () => {
  it("干净蓝图（含干净 locations/planes/powerSystems）保持 Object.is 零拷贝快路径", () => {
    const clean: WorldBlueprint = {
      ...validBaseBlueprint(),
      powerSystems: [{ id: "p1", name: "修仙", direction: "ascending", ranks: [{ id: "r1", name: "炼气", order: 1 }] }],
      locations: [
        { id: "a", name: "青州" },
        { id: "b", name: "玄霜峰", parentId: "a" },
      ],
      planes: [{ id: "pl1", name: "太虚", ruleOverride: "禁飞" }],
    }
    expect(Object.is(normalizeWorldBlueprint(clean), clean)).toBe(true)

    // 空数组 locations=[] / planes=[] 在无变更项时也走快路径
    const cleanEmptyArrays: WorldBlueprint = {
      ...validBaseBlueprint(),
      locations: [],
      planes: [],
    }
    expect(Object.is(normalizeWorldBlueprint(cleanEmptyArrays), cleanEmptyArrays)).toBe(true)
  })

  it("畸形字段、3 节点父子环、汇入已完成链的节点、非法/未裁剪位面与非数组扩展均被规范化", () => {
    const messy = {
      version: "   ",
      worldType: 42 as unknown as string,
      layers: {
        axioms: "not-array" as unknown as string[],
        background: ["有效", "   ", 123 as unknown as string],
        geography: [],
        cultures: ["   "],
      },
      crossRefs: "not-array" as unknown as WorldBlueprint["crossRefs"],
      realityPolicy: "bad" as unknown as WorldBlueprint["realityPolicy"],
      axiomsStructured: [],
      powerSystems: [
        { id: "p1", name: "修仙", direction: "ascending", ranks: "bad" as unknown as [] },
      ],
      entryMeta: [] as unknown as WorldBlueprint["entryMeta"],
      locations: [
        null as unknown as NonNullable<WorldBlueprint["locations"]>[number],
        { id: " ", name: "无ID" },
        { id: "l-blank", name: "   " },
        { id: "root", name: " 九州 " },
        { id: "mid", name: "青州", parentId: "root" },
        { id: "leaf", name: "玄霜峰", parentId: "mid" },
        { id: "self-loop", name: "自指谷", parentId: "self-loop" },
        { id: "dangling", name: "悬空岛", parentId: "ghost-id" },
        // 3 节点环：c1 -> c2 -> c3 -> c1
        { id: "c1", name: "环一", parentId: "c2" },
        { id: "c2", name: "环二", parentId: "c3" },
        { id: "c3", name: "环三", parentId: "c1" },
      ],
      planes: [
        null as unknown as NonNullable<WorldBlueprint["planes"]>[number],
        { id: "", name: "x", ruleOverride: "y" },
        { id: "p-bad", name: "无规则", ruleOverride: "  " },
        { id: "p-trim", name: " 太虚 ", ruleOverride: " 禁飞 " },
        { id: "p-clean", name: "灵境", ruleOverride: "倍增" },
      ],
    } as WorldBlueprint

    const norm = normalizeWorldBlueprint(messy)
    expect(norm.version).toBe("1.0")
    expect(norm.worldType).toBe("")
    expect(norm.layers.axioms).toBeUndefined()
    expect(norm.layers.background).toEqual(["有效"])
    expect(norm.layers.geography).toEqual([])
    expect(norm.layers.cultures).toBeUndefined()
    expect(norm.crossRefs).toEqual([])
    expect(norm.realityPolicy).toBeUndefined()
    expect(norm.axiomsStructured).toBeUndefined()
    expect(norm.powerSystems?.[0]?.ranks).toEqual([])
    expect(norm.entryMeta).toBeUndefined()
    expect(norm.locations?.find((l) => l.id === "root")?.name).toBe("九州")
    expect(norm.locations?.find((l) => l.id === "leaf")?.parentId).toBe("mid")
    // 3 节点环至少有一条边被断开
    const cycleNodes = (norm.locations ?? []).filter((l) => ["c1", "c2", "c3"].includes(l.id))
    expect(cycleNodes.some((l) => l.parentId === undefined)).toBe(true)
    expect(norm.planes).toEqual([
      { id: "p-trim", name: "太虚", ruleOverride: "禁飞" },
      { id: "p-clean", name: "灵境", ruleOverride: "倍增" },
    ])

    // layers 为 null、powerSystems/locations/planes 均为非数组且有效拓展字段保留
    const badContainers = {
      version: "1.0",
      worldType: "玄幻",
      layers: null as unknown as WorldBlueprint["layers"],
      crossRefs: [{ from: "axioms", to: "geography", term: "x" }],
      realityPolicy: { mode: "fantasy", conflictPriority: "setting_first" },
      axiomsStructured: [
        { id: "a1", title: "t", statement: "s", authority: "fiction_overrides_reality", enforcement: "prompt_only" },
      ],
      powerSystems: "bad" as unknown as WorldBlueprint["powerSystems"],
      entryMeta: { "axioms:x": { tier: "core" } },
      locations: "bad" as unknown as WorldBlueprint["locations"],
      planes: "bad" as unknown as WorldBlueprint["planes"],
    } as WorldBlueprint
    const normContainers = normalizeWorldBlueprint(badContainers)
    expect(normContainers.layers).toEqual({})
    expect(normContainers.realityPolicy?.mode).toBe("fantasy")
    expect(normContainers.axiomsStructured).toHaveLength(1)
    expect(normContainers.entryMeta?.["axioms:x"]?.tier).toBe("core")
    expect(normContainers.powerSystems).toBeUndefined()
    expect(normContainers.locations).toBeUndefined()
    expect(normContainers.planes).toBeUndefined()

    // 全部为非法项的 locations/planes 被清理为 undefined
    const allInvalid = normalizeWorldBlueprint({
      ...validBaseBlueprint(),
      locations: [{ id: "", name: "" }],
      planes: [{ id: "", name: "", ruleOverride: "" }],
    })
    expect(allInvalid.locations).toBeUndefined()
    expect(allInvalid.planes).toBeUndefined()
  })
})

describe("loadWorldBlueprintReadOnly 全分支测试", () => {
  it("空路径、缺失/非缺失读错、空白内容、BOM 合法 JSON 与各类非法结构（failOnCorrupt true/false）", async () => {
    expect(await loadWorldBlueprintReadOnly("")).toEqual({ loaded: false, blueprint: null })
    expect(await loadWorldBlueprintReadOnly("///")).toEqual({ loaded: false, blueprint: null })

    // 非缺失 I/O 异常
    const deniedReader = async () => {
      throw new Error("EACCES: permission denied")
    }
    expect(await loadWorldBlueprintReadOnly("C:/p", deniedReader, { failOnCorrupt: false })).toEqual({
      loaded: false,
      blueprint: null,
    })
    const deniedFailClosed = await loadWorldBlueprintReadOnly("C:/p", deniedReader, { failOnCorrupt: true })
    expect(deniedFailClosed.loadError).toContain("EACCES")

    // 空字符串文件
    expect(await loadWorldBlueprintReadOnly("C:/p", async () => "   ")).toEqual({
      loaded: false,
      blueprint: null,
    })

    // 带 UTF-8 BOM 的合法 JSON
    const bomJson = `\uFEFF${JSON.stringify(validBaseBlueprint())}`
    const bomRes = await loadWorldBlueprintReadOnly("C:/p", async () => bomJson)
    expect(bomRes.loaded).toBe(true)
    expect(bomRes.blueprint?.worldType).toBe("仙侠")

    // 非法根类型与非法数组字段（failOnCorrupt: false 与 true 均覆盖）
    const invalidPayloads = [
      "[]",
      JSON.stringify({ axiomsStructured: {} }),
      JSON.stringify({ powerSystems: "bad" }),
      JSON.stringify({ locations: 123 }),
      JSON.stringify({ planes: {} }),
      "{broken",
    ]
    for (const payload of invalidPayloads) {
      const silent = await loadWorldBlueprintReadOnly("C:/p", async () => payload, { failOnCorrupt: false })
      expect(silent).toEqual({ loaded: false, blueprint: null })
      const strict = await loadWorldBlueprintReadOnly("C:/p", async () => payload, { failOnCorrupt: true })
      expect(strict.loaded).toBe(false)
      expect(strict.blueprint).toBeNull()
      expect(strict.loadError).toBeTruthy()
    }
  })
})

describe("mergeWorldBlueprintPatch 与 derive/deriveAndSave 覆盖率测试", () => {
  beforeEach(() => {
    mem.files.clear()
    mockListEntityFiles.mockReset()
    mockListEntityFiles.mockResolvedValue([])
  })

  it("mergeWorldBlueprintPatch 覆盖 existing=null、merge/replace、所有扩展字段深合并与清空 realityPolicy", () => {
    // existing=null + fillMissingRequired 默认 idea 兜底
    const fromNull = mergeWorldBlueprintPatch(null, { fillMissingRequired: true })
    expect(fromNull.worldType).toBe("fantasy")
    expect(fromNull.version).toBe("1.0")
    expect(fromNull.layers.axioms?.[0]).toContain("未命名作品")
    expect(fromNull.layers.conflicts?.[0]).toContain("核心矛盾待进一步细化")

    const base: WorldBlueprint = {
      ...validBaseBlueprint(),
      layers: {
        ...validBaseBlueprint().layers,
        factions: ["青云宗", "   ", 123 as unknown as string, "青云宗"],
      },
      crossRefs: [{ from: "axioms", to: "geography", term: "青州" }],
      realityPolicy: { mode: "historical", conflictPriority: "history_first", note: "旧" },
      axiomsStructured: [
        {
          id: "a1",
          title: "公理1",
          statement: "陈述1",
          authority: "fiction_overrides_reality",
          enforcement: "hard_block",
          forbidTerms: ["禁1"],
          exemptPhrases: ["免1"],
        },
      ],
      powerSystems: [
        {
          id: "p1",
          name: "体系1",
          direction: "ascending",
          allowRegressionPhrases: ["散功"],
          ranks: [{ id: "r1", name: "炼气", order: 1, aliases: ["凝气"], forbidAbilityTerms: ["飞行"] }],
        },
      ],
      entryMeta: { "axioms:灵气守恒": { tier: "core" } },
      locations: [{ id: "l1", name: "青州" }],
      planes: [{ id: "pl1", name: "太虚", ruleOverride: "禁飞" }],
    }

    // merge 模式：覆盖非法层键/非数组、非法/空/重复 crossRefs、扩展字段按 id 合并
    const merged = mergeWorldBlueprintPatch(base, {
      version: "1.2",
      worldType: "玄幻",
      layers: {
        ...({ unknownLayer: ["跳过"] } as unknown as Partial<Record<WorldLayer, string[]>>),
        geography: "bad" as unknown as string[],
        factions: ["玄霜阁"],
      },
      crossRefs: [
        { from: "invalid" as WorldLayer, to: "geography", term: "忽略" },
        { from: "axioms", to: "geography", term: "   " },
        { from: "axioms", to: "geography", term: "青州" },
        { from: "factions", to: "geography", term: "青州" },
      ],
      realityPolicy: { mode: "altered_history", conflictPriority: "balanced" },
      axiomsStructured: [
        { id: "a2", title: "公理2", statement: "陈述2", authority: "reality_baseline", enforcement: "prompt_only" },
      ],
      powerSystems: [
        { id: "p2", name: "体系2", direction: "descending", ranks: undefined as unknown as [] },
      ],
      entryMeta: { "factions:玄霜阁": { tier: "background" } },
      planes: [{ id: "pl2", name: "灵境", ruleOverride: "倍增" }],
    })
    expect(merged.version).toBe("1.2")
    expect(merged.layers.factions).toEqual(["青云宗", "玄霜阁"])
    expect(merged.crossRefs).toHaveLength(2)
    expect(merged.realityPolicy?.mode).toBe("altered_history")
    expect(merged.axiomsStructured).toHaveLength(2)
    expect(merged.powerSystems).toHaveLength(2)
    expect(merged.powerSystems?.[1]?.ranks).toEqual([])
    expect(Object.keys(merged.entryMeta ?? {})).toHaveLength(2)
    expect(merged.planes).toHaveLength(2)

    // replace 模式 + realityPolicy: null 清空 + crossRefs/axioms/powerSystems/entryMeta/planes 替换
    const replaced = mergeWorldBlueprintPatch(base, {
      mode: "replace",
      realityPolicy: null,
      crossRefs: [{ from: "cultures", to: "geography", term: "青州" }],
      axiomsStructured: [
        { id: "a-new", title: "新", statement: "新陈述", authority: "reality_baseline", enforcement: "prompt_only" },
      ],
      powerSystems: [{ id: "p-new", name: "新体系", direction: "ascending", ranks: [] }],
      entryMeta: { "cultures:宗门礼制": { tier: "core" } },
      locations: [{ id: "l-new", name: "新大陆" }],
      planes: [{ id: "pl-new", name: "新位面", ruleOverride: "新规则" }],
    })
    expect(replaced.realityPolicy).toBeUndefined()
    expect(replaced.crossRefs).toEqual([{ from: "cultures", to: "geography", term: "青州" }])
    expect(replaced.axiomsStructured?.map((a) => a.id)).toEqual(["a-new"])
    expect(replaced.powerSystems?.map((p) => p.id)).toEqual(["p-new"])
    expect(Object.keys(replaced.entryMeta ?? {})).toEqual(["cultures:宗门礼制"])
    expect(replaced.locations?.map((l) => l.id)).toEqual(["l-new"])
    expect(replaced.planes?.map((p) => p.id)).toEqual(["pl-new"])

    // existing=null 时入参 merge entryMeta（走 existing ? cloneMap : {} 的假分支）
    const metaOnNull = mergeWorldBlueprintPatch(null, {
      entryMeta: { "axioms:规则": { tier: "core" } },
    })
    expect(metaOnNull.entryMeta).toEqual({ "axioms:规则": { tier: "core" } })
  })

  it("deriveWorldBlueprint（无 seed / 有实体聚类 / 空实体 / 读取异常 / 有 seed 保底）与 deriveAndSaveWorldBlueprint 磁盘回读与显式 existing", async () => {
    // 1) 无 seed + 多子目录实体聚类（含重复同层、顶层散装与未知子目录）
    mockListEntityFiles.mockResolvedValueOnce([
      { name: "长安城", path: "wiki/entities/locations/长安城.md" },
      { name: "边城", path: "wiki/entities/locations/边城.md" },
      { name: "主角", path: "wiki/entities/characters/主角.md" },
      { name: "散装", path: "wiki/entities/散装.md" },
      { name: "未知", path: "wiki/entities/unknown-dir/未知.md" },
    ])
    const derived = await deriveWorldBlueprint("proj///", "东方玄幻")
    expect(derived.layers.geography).toEqual(["边城", "长安城"])
    expect(derived.layers.cultures).toEqual(["主角"])
    expect(derived.layers.technology).toBeUndefined()

    // 2) 无 seed + 空实体 -> 5 个必填层保底为空数组
    mockListEntityFiles.mockResolvedValueOnce([])
    const derivedEmpty = await deriveWorldBlueprint("proj")
    for (const layer of REQUIRED_WORLD_LAYERS) {
      expect(derivedEmpty.layers[layer]).toEqual([])
    }

    // 3) listEntityFiles 异常 -> 降级空实体不抛错
    mockListEntityFiles.mockRejectedValueOnce(new Error("io-err"))
    const derivedErr = await deriveWorldBlueprint("proj")
    expect(derivedErr.layers.axioms).toEqual([])

    // 4) 带 seed 但 fillMissingRequired=false 且无实体无 existing -> 5 个必填层置空数组
    const emptyWithSeed = await deriveWorldBlueprint("proj", "仙侠", { fillMissingRequired: false })
    for (const layer of REQUIRED_WORLD_LAYERS) {
      expect(emptyWithSeed.layers[layer]).toEqual([])
    }

    // 5) deriveAndSaveWorldBlueprint 带 seed 且省略 existing -> 自动 loadWorldBlueprint 合并既有蓝图
    await saveWorldBlueprint("proj-disk", {
      version: "1.0",
      worldType: "都市",
      layers: { axioms: ["灵气复苏"] },
      crossRefs: [],
    })
    const diskMerged = await deriveAndSaveWorldBlueprint("proj-disk", "都市", {
      fillMissingRequired: true,
      idea: { title: "新纪元", genre: "都市", coreConflict: "觉醒" },
    })
    expect(diskMerged.layers.axioms).toEqual(["灵气复苏"])
    expect(diskMerged.layers.conflicts?.[0]).toContain("觉醒")

    // 6) deriveAndSaveWorldBlueprint 无 seed 与显式 seed.existing 路径
    const savedNoSeed = await deriveAndSaveWorldBlueprint("proj-noseed")
    expect(savedNoSeed.worldType).toBe("fantasy")

    const explicitExisting = createEmptyWorldBlueprint("科幻")
    explicitExisting.layers.axioms = ["光速不可超越"]
    await saveWorldBlueprint("proj-explicit", validBaseBlueprint())
    const saved = await deriveAndSaveWorldBlueprint("proj-explicit", "科幻", {
      existing: explicitExisting,
      fillMissingRequired: true,
    })
    expect(saved.layers.axioms).toEqual(["光速不可超越"])
    const loaded = await loadWorldBlueprint("proj-explicit")
    expect(loaded).toEqual(saved)
  })
})
