// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * main-control-steward-character.spec — 角色灵魂与档案域总管（character_soul_studio）全分支单元测试。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  CharacterAura,
  CharacterAuraBinding,
  CharacterAuraInput,
  CharacterAuraStore,
} from "../character/character-aura-types"
import type { CharacterState, CharacterStateStore } from "../character/character-state"
import { resetStewardJobs } from "./main-control-job-hub"
import {
  CHARACTER_SOUL_ACTION_TIERS,
  createCharacterSoulStudioTool,
} from "./main-control-steward-character"

const mocks = vi.hoisted(() => ({
  listCharacterAuras: vi.fn<(projectPath: string) => Promise<CharacterAura[]>>(),
  loadCharacterAuraStore: vi.fn<(projectPath: string) => Promise<CharacterAuraStore>>(),
  createCustomCharacterAura: vi.fn<
    (projectPath: string, input: CharacterAuraInput) => Promise<CharacterAura>
  >(),
  updateCustomCharacterAura: vi.fn<
    (projectPath: string, auraId: string, patch: Partial<CharacterAuraInput>) => Promise<CharacterAura>
  >(),
  deleteCustomCharacterAura: vi.fn<
    (projectPath: string, auraId: string) => Promise<CharacterAuraStore>
  >(),
  bindCharacterAura: vi.fn<
    (
      projectPath: string,
      binding: CharacterAuraBinding,
      hasCharacterProfile: (projectPath: string, characterName: string) => Promise<boolean>,
    ) => Promise<CharacterAuraStore>
  >(),
  unbindCharacterAura: vi.fn<
    (projectPath: string, characterName: string, auraId?: string) => Promise<CharacterAuraStore>
  >(),
  listBindableNovelCharacters: vi.fn<(projectPath: string) => Promise<string[]>>(),
  hasCharacterProfile: vi.fn<(projectPath: string, characterName: string) => Promise<boolean>>(),
  loadCharacterStates: vi.fn<(projectPath: string) => Promise<CharacterStateStore>>(),
}))

vi.mock("../character/character-aura-store", () => ({
  listCharacterAuras: mocks.listCharacterAuras,
  loadCharacterAuraStore: mocks.loadCharacterAuraStore,
  createCustomCharacterAura: mocks.createCustomCharacterAura,
  updateCustomCharacterAura: mocks.updateCustomCharacterAura,
  deleteCustomCharacterAura: mocks.deleteCustomCharacterAura,
  bindCharacterAura: mocks.bindCharacterAura,
  unbindCharacterAura: mocks.unbindCharacterAura,
}))

vi.mock("../character/bindable-characters", () => ({
  listBindableNovelCharacters: mocks.listBindableNovelCharacters,
}))

vi.mock("../character/character-aura-context", () => ({
  hasCharacterProfile: mocks.hasCharacterProfile,
}))

vi.mock("../character/character-state", () => ({
  loadCharacterStates: mocks.loadCharacterStates,
}))

const PROJECT_PATH = "/books/demo-novel"

function makeAura(overrides: Partial<CharacterAura> = {}): CharacterAura {
  return {
    id: "aura-builtin-1",
    builtIn: true,
    name: "Zhuge Liang",
    category: "谋士",
    sourceNote: "内置模板",
    corpus: "淡泊明志，宁静致远。",
    styleDescription: "言辞克制、逻辑严密",
    behaviorRules: "先谋后动",
    boundaries: "不失底线",
    notes: "示例备注",
    ...overrides,
  }
}

function makeCharacterState(name: string, index: number): CharacterState {
  return {
    characterName: name,
    currentLocation: `城池-${index}`,
    status: "正常",
    equipment: [],
    abilities: [],
    relationships: {},
    lastUpdatedChapter: index,
    lastUpdatedAt: "2026-12-12T00:00:00Z",
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.listCharacterAuras.mockResolvedValue([])
  mocks.loadCharacterAuraStore.mockResolvedValue({ customAuras: [], bindings: [] })
  mocks.listBindableNovelCharacters.mockResolvedValue([])
  mocks.hasCharacterProfile.mockResolvedValue(true)
  mocks.loadCharacterStates.mockResolvedValue({
    characters: [],
    lastUpdated: "2026-12-12T00:00:00Z",
  })
})

afterEach(() => {
  resetStewardJobs()
})

describe("main-control-steward-character 元数据、权限与预览", () => {
  it("暴露完整工具契约并按 standard / high_autonomy 准确解析权限", () => {
    const stdTool = createCharacterSoulStudioTool(PROJECT_PATH, "standard")
    const autoTool = createCharacterSoulStudioTool(PROJECT_PATH, "high_autonomy")

    expect(stdTool.name).toBe("character_soul_studio")
    expect(stdTool.category).toBe("action")
    expect(stdTool.permission).toBe("confirm")
    expect(stdTool.parameters.action?.enum).toEqual(Object.keys(CHARACTER_SOUL_ACTION_TIERS))

    // 只读动作在两种模式下均为 auto
    for (const readAction of ["list_auras", "get_aura", "inspect_character_states"]) {
      expect(stdTool.resolvePermission?.({ action: readAction })).toBe("auto")
      expect(autoTool.resolvePermission?.({ action: readAction })).toBe("auto")
    }

    // 常规写动作：standard 需 confirm，high_autonomy 放行 auto（破坏性参数除外）
    for (const writeAction of [
      "upsert_custom_aura",
      "bind_character_aura",
      "unbind_character_aura",
    ]) {
      expect(stdTool.resolvePermission?.({ action: writeAction })).toBe("confirm")
      expect(autoTool.resolvePermission?.({ action: writeAction })).toBe("auto")
      expect(autoTool.resolvePermission?.({ action: writeAction, mode: "replace" })).toBe("confirm")
      expect(autoTool.resolvePermission?.({ action: writeAction, overwrite: true })).toBe("confirm")
      expect(autoTool.resolvePermission?.({ action: writeAction, destructive: true })).toBe(
        "confirm",
      )
    }

    // 高危删除与未知动作在两种模式下始终 fail-closed confirm
    expect(stdTool.resolvePermission?.({ action: "delete_custom_aura" })).toBe("confirm")
    expect(autoTool.resolvePermission?.({ action: "delete_custom_aura" })).toBe("confirm")
    expect(stdTool.resolvePermission?.({ action: "unknown_action" })).toBe("confirm")
    expect(autoTool.resolvePermission?.({ action: "unknown_action" })).toBe("confirm")
    expect(autoTool.resolvePermission?.({})).toBe("confirm")
    expect(autoTool.resolvePermission?.({ action: 123 })).toBe("confirm")
  })

  it("generatePreview 按风险等级标注确认级别，处理未知/缺省 action 并截断超长参数", async () => {
    const tool = createCharacterSoulStudioTool(PROJECT_PATH, "standard")

    const deletePreview = await tool.generatePreview?.({
      action: "delete_custom_aura",
      auraId: "custom-1",
    })
    expect(deletePreview).toContain("高危确认")
    expect(deletePreview).toContain("character_soul_studio.delete_custom_aura")
    expect(deletePreview).toContain("custom-1")

    const writePreview = await tool.generatePreview?.({
      action: "upsert_custom_aura",
      name: "冷面剑客",
    })
    expect(writePreview).toContain("常规写入")
    expect(writePreview).toContain("character_soul_studio.upsert_custom_aura")

    const unknownActionPreview = await tool.generatePreview?.({ action: "unknown_op" })
    expect(unknownActionPreview).toContain("高危确认")
    expect(unknownActionPreview).toContain("character_soul_studio.unknown_op")

    const emptyActionPreview = await tool.generatePreview?.({ action: "   " })
    expect(emptyActionPreview).toContain("高危确认")
    expect(emptyActionPreview).toContain("character_soul_studio.(未知)")

    const nonStringActionPreview = await tool.generatePreview?.({
      action: 99,
      payload: "x".repeat(600),
    })
    expect(nonStringActionPreview).toContain("高危确认")
    expect(nonStringActionPreview).toContain("character_soul_studio.(未知)")
    const summaryPart = nonStringActionPreview?.split("参数摘要：")[1] ?? ""
    expect(summaryPart.length).toBeLessThanOrEqual(420)
  })
})

describe("main-control-steward-character list_auras 与 get_aura", () => {
  it("list_auras 聚合内置与自定义灵魂、缺省分类、超长风格截断与可绑定角色列表", async () => {
    const longStyle = "言".repeat(150)
    const builtin = makeAura({
      id: "builtin-1",
      builtIn: true,
      name: "谋士甲",
      category: "智谋",
      styleDescription: longStyle,
    })
    const custom = makeAura({
      id: "custom-1",
      builtIn: false,
      name: "独行侠",
      category: undefined,
      styleDescription: "惜字如金",
    })
    const bindings: CharacterAuraBinding[] = [
      { characterName: "林远", auraId: "custom-1", aliases: ["阿远"] },
    ]
    mocks.listCharacterAuras.mockResolvedValue([builtin, custom])
    mocks.loadCharacterAuraStore.mockResolvedValue({ customAuras: [custom], bindings })
    mocks.listBindableNovelCharacters.mockResolvedValue(["林远", "苏晴"])

    const tool = createCharacterSoulStudioTool(PROJECT_PATH, "standard")
    const out = await tool.execute({ action: "list_auras" })
    const parsed = JSON.parse(out) as {
      ok: boolean
      totalAuras: number
      builtInCount: number
      customCount: number
      auras: Array<{ id: string; category: string; styleDescription: string }>
      bindings: CharacterAuraBinding[]
      bindableCharacters: string[]
    }

    expect(parsed.ok).toBe(true)
    expect(parsed.totalAuras).toBe(2)
    expect(parsed.builtInCount).toBe(1)
    expect(parsed.customCount).toBe(1)
    expect(parsed.auras[0]?.category).toBe("智谋")
    expect(parsed.auras[0]?.styleDescription).toHaveLength(120)
    expect(parsed.auras[1]?.category).toBe("")
    expect(parsed.bindings).toEqual(bindings)
    expect(parsed.bindableCharacters).toEqual(["林远", "苏晴"])
  })

  it("list_auras 在可绑定角色扫描失败时经 stewardCatchFallback 降级为空数组", async () => {
    mocks.listCharacterAuras.mockResolvedValue([makeAura()])
    mocks.loadCharacterAuraStore.mockResolvedValue({ customAuras: [], bindings: [] })
    mocks.listBindableNovelCharacters.mockRejectedValue(new Error("wiki read failed"))

    const tool = createCharacterSoulStudioTool(PROJECT_PATH, "standard")
    const parsed = JSON.parse(await tool.execute({ action: "list_auras" })) as {
      ok: boolean
      bindableCharacters: string[]
    }

    expect(parsed.ok).toBe(true)
    expect(parsed.bindableCharacters).toEqual([])
  })

  it("get_aura 支持按 auraId 精确查询、按 name 忽略大小写查询及未命中报错", async () => {
    const auraA = makeAura({ id: "aura-a", name: "Sherlock" })
    const auraB = makeAura({ id: "aura-b", name: "林青" })
    mocks.listCharacterAuras.mockResolvedValue([auraA, auraB])

    const tool = createCharacterSoulStudioTool(PROJECT_PATH, "standard")

    const byId = JSON.parse(await tool.execute({ action: "get_aura", auraId: " aura-b " })) as {
      ok: boolean
      aura: CharacterAura
    }
    expect(byId.ok).toBe(true)
    expect(byId.aura.id).toBe("aura-b")

    const byName = JSON.parse(await tool.execute({ action: "get_aura", name: "  SHERLOCK " })) as {
      ok: boolean
      aura: CharacterAura
    }
    expect(byName.ok).toBe(true)
    expect(byName.aura.id).toBe("aura-a")

    const notFound = await tool.execute({
      action: "get_aura",
      auraId: "missing-id",
      name: "Unknown",
    })
    expect(notFound).toBe('错误：未找到角色灵魂（auraId="missing-id", name="unknown"）。')

    const emptyQuery = await tool.execute({ action: "get_aura" })
    expect(emptyQuery).toBe('错误：未找到角色灵魂（auraId="", name=""）。')
  })
})

describe("main-control-steward-character upsert_custom_aura", () => {
  it("提供 auraId 时执行更新，仅提取允许的字符串字段并忽略非字符串字段", async () => {
    const updatedAura = makeAura({
      id: "custom-9",
      builtIn: false,
      name: "新名字",
      styleDescription: "冷静犀利",
    })
    mocks.updateCustomCharacterAura.mockResolvedValue(updatedAura)
    const bumpDataVersion = vi.fn()

    const tool = createCharacterSoulStudioTool(PROJECT_PATH, "high_autonomy", { bumpDataVersion })
    const out = await tool.execute({
      action: "upsert_custom_aura",
      auraId: " custom-9 ",
      name: "新名字",
      styleDescription: "冷静犀利",
      expressionDna: "短句为主",
      notes: "",
      category: 12345,
      behaviorRules: null,
      ignoredExtraField: "should-not-pass",
    })

    expect(mocks.updateCustomCharacterAura).toHaveBeenCalledWith(PROJECT_PATH, "custom-9", {
      name: "新名字",
      styleDescription: "冷静犀利",
      expressionDna: "短句为主",
      notes: "",
    })
    expect(bumpDataVersion).toHaveBeenCalledTimes(1)

    const parsed = JSON.parse(out) as { ok: boolean; mode: string; aura: CharacterAura }
    expect(parsed).toEqual({ ok: true, mode: "updated", aura: updatedAura })
  })

  it("新建自定义灵魂：缺少非空 name 返回校验错误", async () => {
    const tool = createCharacterSoulStudioTool(PROJECT_PATH, "standard")
    expect(await tool.execute({ action: "upsert_custom_aura" })).toBe(
      "错误：新建自定义灵魂需要非空 name。",
    )
    expect(await tool.execute({ action: "upsert_custom_aura", name: "   " })).toBe(
      "错误：新建自定义灵魂需要非空 name。",
    )
    expect(await tool.execute({ action: "upsert_custom_aura", name: 42 })).toBe(
      "错误：新建自定义灵魂需要非空 name。",
    )
    expect(mocks.createCustomCharacterAura).not.toHaveBeenCalled()
  })

  it("新建自定义灵魂：最小字段路径省略可选字段且允许缺省 deps", async () => {
    const created = makeAura({ id: "custom-min", builtIn: false, name: "极简灵魂" })
    mocks.createCustomCharacterAura.mockResolvedValue(created)

    // 不传 deps，验证 tryBumpDataVersion 在 host-port 未初始化时安全跳过
    const tool = createCharacterSoulStudioTool(PROJECT_PATH, "standard")
    const out = await tool.execute({
      action: "upsert_custom_aura",
      name: "  极简灵魂  ",
    })

    expect(mocks.createCustomCharacterAura).toHaveBeenCalledWith(PROJECT_PATH, {
      name: "极简灵魂",
      sourceNote: "",
      corpus: "",
      styleDescription: "",
      behaviorRules: "",
      boundaries: "",
      notes: "",
    })
    const parsed = JSON.parse(out) as { ok: boolean; mode: string; aura: CharacterAura }
    expect(parsed).toEqual({ ok: true, mode: "created", aura: created })
  })

  it("新建自定义灵魂：全量字段路径透传全部 6 个可选扩展字段与核心字段", async () => {
    const created = makeAura({ id: "custom-full", builtIn: false, name: "全维谋士" })
    mocks.createCustomCharacterAura.mockResolvedValue(created)
    const bumpDataVersion = vi.fn()

    const tool = createCharacterSoulStudioTool(PROJECT_PATH, "high_autonomy", { bumpDataVersion })
    const out = await tool.execute({
      action: "upsert_custom_aura",
      name: " 全维谋士 ",
      category: " 权谋 ",
      sourceNote: " 典籍 ",
      corpus: " 语料 ",
      styleDescription: " 克制 ",
      behaviorRules: " 谋定而后动 ",
      boundaries: " 不滥杀 ",
      notes: " 备注 ",
      expressionDna: " 对仗短句 ",
      mentalModel: " 博弈推演 ",
      decisionHeuristics: " 最小代价 ",
      valueAntiPatterns: " 意气用事 ",
      honestyBoundaries: " 事实不虚构 ",
    })

    expect(mocks.createCustomCharacterAura).toHaveBeenCalledWith(PROJECT_PATH, {
      name: "全维谋士",
      category: "权谋",
      sourceNote: "典籍",
      corpus: "语料",
      styleDescription: "克制",
      behaviorRules: "谋定而后动",
      boundaries: "不滥杀",
      notes: "备注",
      expressionDna: "对仗短句",
      mentalModel: "博弈推演",
      decisionHeuristics: "最小代价",
      valueAntiPatterns: "意气用事",
      honestyBoundaries: "事实不虚构",
    })
    expect(bumpDataVersion).toHaveBeenCalledTimes(1)
    expect((JSON.parse(out) as { mode: string }).mode).toBe("created")
  })
})

describe("main-control-steward-character delete / bind / unbind / inspect_character_states", () => {
  it("delete_custom_aura：缺参拦截与正常删除计数", async () => {
    const bumpDataVersion = vi.fn()
    const tool = createCharacterSoulStudioTool(PROJECT_PATH, "standard", { bumpDataVersion })

    expect(await tool.execute({ action: "delete_custom_aura" })).toBe(
      "错误：delete_custom_aura 需要 auraId。",
    )
    expect(mocks.deleteCustomCharacterAura).not.toHaveBeenCalled()

    mocks.deleteCustomCharacterAura.mockResolvedValue({
      customAuras: [makeAura({ id: "custom-keep", builtIn: false })],
      bindings: [{ characterName: "林远", auraId: "custom-keep" }],
    })
    const parsed = JSON.parse(
      await tool.execute({ action: "delete_custom_aura", auraId: " custom-del " }),
    ) as {
      ok: boolean
      deletedAuraId: string
      remainingCustomCount: number
      remainingBindingCount: number
    }

    expect(mocks.deleteCustomCharacterAura).toHaveBeenCalledWith(PROJECT_PATH, "custom-del")
    expect(bumpDataVersion).toHaveBeenCalledTimes(1)
    expect(parsed).toEqual({
      ok: true,
      deletedAuraId: "custom-del",
      remainingCustomCount: 1,
      remainingBindingCount: 1,
    })
  })

  it("bind_character_aura：缺参拦截、aliases 清洗过滤与空 aliases 省略", async () => {
    const bumpDataVersion = vi.fn()
    const tool = createCharacterSoulStudioTool(PROJECT_PATH, "high_autonomy", { bumpDataVersion })

    expect(await tool.execute({ action: "bind_character_aura", auraId: "a1" })).toBe(
      "错误：bind_character_aura 需要 characterName 与 auraId。",
    )
    expect(await tool.execute({ action: "bind_character_aura", characterName: "林远" })).toBe(
      "错误：bind_character_aura 需要 characterName 与 auraId。",
    )

    const boundStore: CharacterAuraStore = {
      customAuras: [],
      bindings: [{ characterName: "林远", auraId: "a1", aliases: ["阿远", "林公子"] }],
    }
    mocks.bindCharacterAura.mockResolvedValue(boundStore)

    const withAliases = JSON.parse(
      await tool.execute({
        action: "bind_character_aura",
        characterName: " 林远 ",
        auraId: " a1 ",
        aliases: [" 阿远 ", "   ", 123, null, "林公子"],
      }),
    ) as { ok: boolean; characterName: string; auraId: string; bindings: CharacterAuraBinding[] }

    expect(mocks.bindCharacterAura).toHaveBeenCalledWith(
      PROJECT_PATH,
      { characterName: "林远", auraId: "a1", aliases: ["阿远", "林公子"] },
      mocks.hasCharacterProfile,
    )
    expect(withAliases).toEqual({
      ok: true,
      characterName: "林远",
      auraId: "a1",
      bindings: boundStore.bindings,
    })

    // 非数组或全空 aliases 时不附加 aliases 字段
    mocks.bindCharacterAura.mockResolvedValue({
      customAuras: [],
      bindings: [{ characterName: "苏晴", auraId: "a2" }],
    })
    await tool.execute({
      action: "bind_character_aura",
      characterName: "苏晴",
      auraId: "a2",
      aliases: "not-an-array",
    })
    expect(mocks.bindCharacterAura).toHaveBeenLastCalledWith(
      PROJECT_PATH,
      { characterName: "苏晴", auraId: "a2" },
      mocks.hasCharacterProfile,
    )
    expect(bumpDataVersion).toHaveBeenCalledTimes(2)
  })

  it("unbind_character_aura：缺参拦截、带/不带 auraId 解绑", async () => {
    const bumpDataVersion = vi.fn()
    const tool = createCharacterSoulStudioTool(PROJECT_PATH, "standard", { bumpDataVersion })

    expect(await tool.execute({ action: "unbind_character_aura" })).toBe(
      "错误：unbind_character_aura 需要 characterName。",
    )

    mocks.unbindCharacterAura.mockResolvedValue({ customAuras: [], bindings: [] })
    const res1 = JSON.parse(
      await tool.execute({
        action: "unbind_character_aura",
        characterName: " 林远 ",
        auraId: " a1 ",
      }),
    ) as { ok: boolean; characterName: string; remainingBindings: CharacterAuraBinding[] }
    expect(mocks.unbindCharacterAura).toHaveBeenCalledWith(PROJECT_PATH, "林远", "a1")
    expect(res1).toEqual({ ok: true, characterName: "林远", remainingBindings: [] })

    await tool.execute({
      action: "unbind_character_aura",
      characterName: "苏晴",
      auraId: "   ",
    })
    expect(mocks.unbindCharacterAura).toHaveBeenLastCalledWith(PROJECT_PATH, "苏晴", undefined)
    expect(bumpDataVersion).toHaveBeenCalledTimes(2)
  })

  it("inspect_character_states：无过滤上限 50 条与按 characterName 忽略大小写过滤", async () => {
    const characters = Array.from({ length: 55 }, (_, idx) =>
      makeCharacterState(idx === 52 ? "Alice_Hero" : `角色-${idx + 1}`, idx + 1),
    )
    const bindings: CharacterAuraBinding[] = [{ characterName: "Alice_Hero", auraId: "a1" }]
    mocks.loadCharacterStates.mockResolvedValue({
      characters,
      lastUpdated: "2026-12-12T00:00:00Z",
    })
    mocks.loadCharacterAuraStore.mockResolvedValue({ customAuras: [], bindings })

    const tool = createCharacterSoulStudioTool(PROJECT_PATH, "standard")

    const unfiltered = JSON.parse(await tool.execute({ action: "inspect_character_states" })) as {
      ok: boolean
      totalCharacters: number
      bindings: CharacterAuraBinding[]
      characters: CharacterState[]
    }
    expect(unfiltered.ok).toBe(true)
    expect(unfiltered.totalCharacters).toBe(55)
    expect(unfiltered.characters).toHaveLength(50)
    expect(unfiltered.bindings).toEqual(bindings)

    const filtered = JSON.parse(
      await tool.execute({ action: "inspect_character_states", characterName: "  alice " }),
    ) as {
      ok: boolean
      totalCharacters: number
      characters: CharacterState[]
    }
    expect(filtered.ok).toBe(true)
    expect(filtered.totalCharacters).toBe(55)
    expect(filtered.characters).toHaveLength(1)
    expect(filtered.characters[0]?.characterName).toBe("Alice_Hero")
  })
})

describe("main-control-steward-character 未知动作与异常捕获", () => {
  it("未知或空 action 返回明确错误提示", async () => {
    const tool = createCharacterSoulStudioTool(PROJECT_PATH, "standard")
    expect(await tool.execute({ action: "does_not_exist" })).toBe(
      "错误：character_soul_studio 不支持的 action「does_not_exist」。",
    )
    expect(await tool.execute({ action: "   " })).toBe(
      "错误：character_soul_studio 不支持的 action「(空)」。",
    )
    expect(await tool.execute({})).toBe("错误：character_soul_studio 不支持的 action「(空)」。")
  })

  it("底层 store 抛出 Error 或非 Error 异常时捕获并返回格式化错误", async () => {
    const tool = createCharacterSoulStudioTool(PROJECT_PATH, "standard")

    mocks.listCharacterAuras.mockRejectedValueOnce(new Error("store corrupted"))
    expect(await tool.execute({ action: "list_auras" })).toBe(
      "错误：character_soul_studio 执行失败 - store corrupted",
    )

    mocks.deleteCustomCharacterAura.mockRejectedValueOnce("unexpected string failure")
    expect(await tool.execute({ action: "delete_custom_aura", auraId: "c1" })).toBe(
      "错误：character_soul_studio 执行失败 - unexpected string failure",
    )
  })
})
