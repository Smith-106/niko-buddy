// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 世界设定库辅助函数与子组件覆盖率专项测试：
 * - world-library-helpers.ts
 * - world-library-widgets.tsx
 * - world-cross-refs-section.tsx
 * - world-topology-canvas.tsx
 */

import type { ComponentType, ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react"
import type { WorldBlueprint, WorldLayer } from "@/lib/novel/canon"
import { worldEntryMetaKey } from "@/lib/novel/canon"

configure({ asyncUtilTimeout: 5000 })

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => undefined },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}::${JSON.stringify(opts)}` : key,
  }),
}))

const themeState = vi.hoisted(() => ({
  palette: {
    isDark: false,
    primary: "#2563eb",
    foreground: "#111827",
    card: "#ffffff",
    border: "#e5e7eb",
  },
}))

vi.mock("@/lib/visual-theme-palette", () => ({
  useVisualThemePalette: () => themeState.palette,
}))

interface MockFlowNode {
  id: string
  type?: string
  data: Record<string, unknown>
}

interface CapturedFlowProps {
  readonly nodes: readonly MockFlowNode[]
  readonly edges: readonly unknown[]
  readonly className?: string
  readonly nodeTypes?: Record<string, ComponentType<{ data: Record<string, unknown>; selected?: boolean }>>
  readonly onNodeClick?: (event: unknown, node: MockFlowNode) => void
  readonly children?: ReactNode
}

const flowSpy = vi.hoisted(() => ({
  lastProps: null as CapturedFlowProps | null,
}))

vi.mock("@xyflow/react", () => ({
  ReactFlow: (props: CapturedFlowProps) => {
    flowSpy.lastProps = props
    const NodeComp = props.nodeTypes?.worldLayer
    return (
      <div data-testid="mock-react-flow" data-theme-class={props.className}>
        {props.nodes.map((node, idx) => (
          <div
            key={node.id}
            data-testid={`mock-flow-wrapper-${node.id}`}
            onClick={() => props.onNodeClick?.({}, node)}
          >
            {NodeComp ? <NodeComp data={node.data} selected={idx === 0} /> : null}
          </div>
        ))}
        {props.children}
      </div>
    )
  },
  Background: () => <div data-testid="mock-flow-bg" />,
  Controls: () => <div data-testid="mock-flow-controls" />,
  Handle: () => <span data-testid="mock-flow-handle" />,
  Position: { Left: "left", Right: "right" },
  MarkerType: { ArrowClosed: "arrowclosed" },
}))

import {
  CORRUPT_BLUEPRINT_ERROR,
  addCrossRefInBlueprint,
  addLayerEntryInBlueprint,
  buildSnapshotFromBlueprint,
  buildWorldLibraryMutations,
  cloneWorldBlueprint,
  collectUnlistedCastLocations,
  computeWorldBlueprintStats,
  createSeedWorldBlueprint,
  getEntryMetaFromBlueprint,
  isCorruptWorldBlueprintError,
  isRequiredWorldLayer,
  removeAxiomInBlueprint,
  removeCrossRefInBlueprint,
  removeLayerEntryInBlueprint,
  removeLocationInBlueprint,
  removePlaneInBlueprint,
  removePowerSystemInBlueprint,
  splitCsvTerms,
  updateCrossRefInBlueprint,
  updateEntryMetaInBlueprint,
  updateLayerEntryInBlueprint,
  updateRealityPolicyInBlueprint,
  updateWorldTypeInBlueprint,
  upsertAxiomInBlueprint,
  upsertLocationInBlueprint,
  upsertPlaneInBlueprint,
  upsertPowerSystemInBlueprint,
  validateCrossRefInput,
  validateLayerEntryInput,
  validateWorldTypeInput,
  wouldCreateLocationCycle,
} from "./world-library-helpers"
import {
  WorldLibraryEmptySeedCard,
  WorldLibraryErrorPanel,
  WorldLayersEditorTable,
  WorldTypeSummaryEditor,
} from "./world-library-widgets"
import { InlineDeleteConfirmChip, WorldCrossRefsSection } from "./world-cross-refs-section"
import { WorldTopologySection, buildWorldTopologyGraph } from "./world-topology-canvas"

function makeBlueprint(overrides: Partial<WorldBlueprint> = {}): WorldBlueprint {
  return {
    version: "1.0",
    worldType: "仙侠",
    layers: {
      axioms: ["灵气守恒"],
      geography: ["青石镇", "云海"],
      magicSystem: ["灵脉"],
    },
    crossRefs: [{ from: "magicSystem", to: "geography", term: "灵脉" }],
    ...overrides,
  }
}

describe("world-library-helpers 覆盖率测试", () => {
  it("错误识别、必填层判定、快照构造、Seed/空骨架构造与深拷贝边界", () => {
    expect(isCorruptWorldBlueprintError(null)).toBe(false)
    expect(isCorruptWorldBlueprintError("")).toBe(false)
    expect(isCorruptWorldBlueprintError(CORRUPT_BLUEPRINT_ERROR)).toBe(true)
    expect(isCorruptWorldBlueprintError("corrupt file")).toBe(true)
    expect(isCorruptWorldBlueprintError("network timeout")).toBe(false)

    expect(isRequiredWorldLayer("axioms")).toBe(true)
    expect(isRequiredWorldLayer("magicSystem")).toBe(false)

    const seed = createSeedWorldBlueprint("东方玄幻", "seed")
    expect(buildSnapshotFromBlueprint(seed).validation.verdict).toBe("complete")
    const empty = createSeedWorldBlueprint(undefined, "empty")
    expect(empty.worldType).toBe("fantasy")
    expect(empty.layers).toEqual({})

    // 深拷贝覆盖缺失/畸形字段与完整 v1.1/v1.2 扩展字段
    const malformed = {
      version: "",
      worldType: undefined as unknown as string,
      layers: undefined as unknown as WorldBlueprint["layers"],
      crossRefs: undefined,
      entryMeta: { k: undefined as unknown as NonNullable<WorldBlueprint["entryMeta"]>[string] },
    } as WorldBlueprint
    const clonedMalformed = cloneWorldBlueprint(malformed)
    expect(clonedMalformed.version).toBe("1.0")
    expect(clonedMalformed.worldType).toBe("")
    expect(clonedMalformed.entryMeta).toBeUndefined()

    const full = makeBlueprint({
      realityPolicy: { mode: "historical", conflictPriority: "history_first", note: "严谨" },
      axiomsStructured: [
        {
          id: "a1",
          title: "公理",
          statement: "不可逆转时间",
          authority: "fiction_overrides_reality",
          enforcement: "hard_block",
          forbidTerms: ["时空穿梭"],
          exemptPhrases: ["传说"],
        },
        {
          id: "a2",
          title: "简公理",
          statement: "灵气有限",
          authority: "reality_baseline",
          enforcement: "prompt_only",
        },
      ],
      powerSystems: [
        {
          id: "p1",
          name: "修仙",
          direction: "ascending",
          allowRegressionPhrases: ["散功"],
          ranks: [
            { id: "r1", name: "炼气", order: 1, aliases: ["凝气"], forbidAbilityTerms: ["飞行"] },
            { id: "r2", name: "筑基", order: 2 },
          ],
        },
        {
          id: "p2",
          name: "无阶",
          direction: "descending",
          ranks: undefined as unknown as NonNullable<WorldBlueprint["powerSystems"]>[number]["ranks"],
        },
      ],
      entryMeta: {
        [worldEntryMetaKey("geography", "青石镇")]: { tier: "core", summary: "起点" },
      },
      locations: [{ id: "l1", name: "青州" }],
      planes: [{ id: "pl1", name: "太虚", ruleOverride: "禁飞" }],
    })
    const clonedFull = cloneWorldBlueprint(full)
    expect(clonedFull).toEqual({
      ...full,
      powerSystems: [full.powerSystems![0], { id: "p2", name: "无阶", direction: "descending", ranks: [] }],
    })
    expect(clonedFull.locations).not.toBe(full.locations)
    expect(clonedFull.planes).not.toBe(full.planes)
  })

  it("表单校验、世界类型、层条目、交叉引用与 CSV 切分纯函数边界", () => {
    const bp = makeBlueprint()
    expect(validateWorldTypeInput("   ")).toEqual({ ok: false, code: "worldTypeRequired" })
    expect(validateWorldTypeInput(" 修真 ")).toEqual({ ok: true, value: "修真" })
    expect(updateWorldTypeInBlueprint(bp, " 诡秘 ").worldType).toBe("诡秘")

    expect(validateLayerEntryInput(bp, "geography", "  ")).toEqual({ ok: false, code: "entryRequired" })
    expect(validateLayerEntryInput(bp, "geography", "青石镇")).toEqual({ ok: false, code: "entryDuplicate" })
    expect(validateLayerEntryInput(bp, "geography", "青石镇", 0)).toEqual({ ok: true, value: "青石镇" })
    expect(validateLayerEntryInput(bp, "factions", "青云宗")).toEqual({ ok: true, value: "青云宗" })

    expect(addLayerEntryInBlueprint(bp, "geography", "青石镇").layers.geography).toEqual(["青石镇", "云海"])
    expect(addLayerEntryInBlueprint(bp, "factions", "青云宗").layers.factions).toEqual(["青云宗"])

    // updateLayerEntryInBlueprint: 越界、校验失败、同名不搬运 meta、改名无 meta 键、改名有 meta 键
    expect(updateLayerEntryInBlueprint(bp, "geography", -1, "X").layers.geography).toEqual(["青石镇", "云海"])
    expect(updateLayerEntryInBlueprint(bp, "geography", 0, "   ").layers.geography).toEqual(["青石镇", "云海"])
    const bpWithMeta = makeBlueprint({
      entryMeta: {
        [worldEntryMetaKey("geography", "青石镇")]: { tier: "core", summary: "首城" },
        [worldEntryMetaKey("geography", "云海")]: { tier: "background" },
      },
    })
    expect(updateLayerEntryInBlueprint(bpWithMeta, "geography", 0, "青石镇").entryMeta).toEqual(bpWithMeta.entryMeta)
    const renamedNoKey = updateLayerEntryInBlueprint(bpWithMeta, "magicSystem", 0, "玄脉")
    expect(renamedNoKey.layers.magicSystem).toEqual(["玄脉"])
    const renamedWithKey = updateLayerEntryInBlueprint(bpWithMeta, "geography", 0, "白石镇")
    expect(renamedWithKey.entryMeta?.[worldEntryMetaKey("geography", "白石镇")]?.summary).toBe("首城")

    // removeLayerEntryInBlueprint: 越界、保留剩余条目与 meta、删空清理键与空 entryMeta
    expect(removeLayerEntryInBlueprint(bp, "geography", 99).layers.geography).toEqual(["青石镇", "云海"])
    const removedOne = removeLayerEntryInBlueprint(bpWithMeta, "geography", 0)
    expect(removedOne.layers.geography).toEqual(["云海"])
    expect(removedOne.entryMeta?.[worldEntryMetaKey("geography", "青石镇")]).toBeUndefined()
    expect(removedOne.entryMeta?.[worldEntryMetaKey("geography", "云海")]).toBeTruthy()
    const removedTwo = removeLayerEntryInBlueprint(removedOne, "geography", 0)
    expect(removedTwo.layers.geography).toBeUndefined()
    expect(removedTwo.entryMeta).toBeUndefined()

    // validateCrossRefInput & CRUD（含非法层名回退）
    expect(validateCrossRefInput(bp, { from: "magicSystem", to: "geography", term: "  " })).toEqual({
      ok: false,
      code: "crossRefTermRequired",
    })
    expect(validateCrossRefInput(bp, { from: "magicSystem", to: "geography", term: "灵脉" })).toEqual({
      ok: false,
      code: "crossRefDuplicate",
    })
    expect(validateCrossRefInput(bp, { from: "magicSystem", to: "geography", term: "灵脉" }, 0)).toEqual({
      ok: true,
      value: { from: "magicSystem", to: "geography", term: "灵脉" },
    })
    const fallbackRef = validateCrossRefInput(
      makeBlueprint({ crossRefs: undefined }),
      { from: "invalid" as WorldLayer, to: "unknown" as WorldLayer, term: "天道" },
    )
    expect(fallbackRef).toEqual({ ok: true, value: { from: "axioms", to: "axioms", term: "天道" } })

    expect(addCrossRefInBlueprint(bp, { from: "magicSystem", to: "geography", term: "  " }).crossRefs).toHaveLength(1)
    expect(addCrossRefInBlueprint(makeBlueprint({ crossRefs: undefined }), { from: "cultures", to: "geography", term: "青石镇" }).crossRefs).toHaveLength(1)
    expect(addCrossRefInBlueprint(bp, { from: "cultures", to: "geography", term: "青石镇" }).crossRefs).toHaveLength(2)
    expect(updateCrossRefInBlueprint(makeBlueprint({ crossRefs: undefined }), 0, { from: "axioms", to: "geography", term: "X" }).crossRefs).toEqual([])
    expect(updateCrossRefInBlueprint(bp, -1, { from: "axioms", to: "geography", term: "X" }).crossRefs).toHaveLength(1)
    expect(updateCrossRefInBlueprint(bp, 0, { from: "axioms", to: "geography", term: " " }).crossRefs).toHaveLength(1)
    expect(updateCrossRefInBlueprint(bp, 0, { from: "magicSystem", to: "geography", term: "玄脉" }).crossRefs).toEqual([
      { from: "magicSystem", to: "geography", term: "玄脉" },
    ])
    expect(removeCrossRefInBlueprint(makeBlueprint({ crossRefs: undefined }), 0).crossRefs).toEqual([])
    expect(removeCrossRefInBlueprint(bp, 99).crossRefs).toHaveLength(1)
    expect(removeCrossRefInBlueprint(bp, 0).crossRefs).toEqual([])

    expect(splitCsvTerms("甲, 乙，丙、丁;戊；甲, ")).toEqual(["甲", "乙", "丙", "丁", "戊"])
  })

  it("宪法/力量体系/条目元数据/地点树（含删中层上移与防环）/位面/角色未收录地点/统计与 mutations 装配", async () => {
    let bp = makeBlueprint()

    // realityPolicy
    bp = updateRealityPolicyInBlueprint(bp, { mode: "altered_history", conflictPriority: "balanced", note: " 微架空 " })
    expect(bp.realityPolicy).toEqual({ mode: "altered_history", conflictPriority: "balanced", note: "微架空" })
    bp = updateRealityPolicyInBlueprint(bp, { mode: "fantasy", conflictPriority: "setting_first", note: "  " })
    expect(bp.realityPolicy).toEqual({ mode: "fantasy", conflictPriority: "setting_first" })
    bp = updateRealityPolicyInBlueprint(bp, undefined)
    expect(bp.realityPolicy).toBeUndefined()

    // axioms CRUD
    bp = upsertAxiomInBlueprint(bp, {
      id: " ax1 ",
      title: " 无枪 ",
      statement: " 禁火器 ",
      layer: "axioms",
      authority: "fiction_overrides_reality",
      enforcement: "hard_block",
      forbidTerms: ["手枪"],
      exemptPhrases: ["古画"],
      lockedAtChapter: 2,
    })
    bp = upsertAxiomInBlueprint(bp, {
      id: "ax2",
      title: "提示",
      statement: "仅提示",
      authority: "reality_baseline",
      enforcement: "prompt_only",
    })
    bp = upsertAxiomInBlueprint(bp, {
      id: "ax1",
      title: "无热兵器",
      statement: "严禁热兵器",
      authority: "fiction_overrides_reality",
      enforcement: "soft_warn",
    })
    expect(bp.axiomsStructured).toHaveLength(2)
    expect(bp.axiomsStructured?.[0]?.title).toBe("无热兵器")
    bp = removeAxiomInBlueprint(bp, "ax1")
    expect(bp.axiomsStructured).toHaveLength(1)
    bp = removeAxiomInBlueprint(bp, "ax2")
    expect(bp.axiomsStructured).toBeUndefined()
    expect(removeAxiomInBlueprint(bp, "missing").axiomsStructured).toBeUndefined()

    // powerSystems CRUD（覆盖无 id/非有限 order/升降序自动秩/subLevels/aliases/ceiling/forbid/cost/regression）
    bp = upsertPowerSystemInBlueprint(bp, {
      id: " ps1 ",
      name: " 修仙 ",
      direction: "ascending",
      costOrTaboo: " 反噬 ",
      allowRegressionPhrases: ["跌境"],
      ranks: [
        { id: "", name: "炼气", order: Number.NaN, subLevels: 9.8, aliases: ["凝气"], ceiling: " 十丈 ", forbidAbilityTerms: ["御剑"] },
        { id: "r2", name: "筑基", order: 2.4, subLevels: 1 },
      ],
    })
    bp = upsertPowerSystemInBlueprint(bp, {
      id: "ps2",
      name: "序列",
      direction: "descending",
      ranks: [
        { id: "s9", name: "序列9", order: 0 },
        { id: "s8", name: "序列8", order: -1 },
      ],
    })
    expect(bp.powerSystems?.[0]?.ranks[0]).toEqual({
      id: "rank-1",
      name: "炼气",
      order: 1,
      subLevels: 9,
      aliases: ["凝气"],
      ceiling: "十丈",
      forbidAbilityTerms: ["御剑"],
    })
    expect(bp.powerSystems?.[1]?.ranks.map((r) => r.order)).toEqual([2, 1])
    // 更新既有 id
    bp = upsertPowerSystemInBlueprint(bp, {
      id: "ps1",
      name: "修仙改",
      direction: "ascending",
      ranks: [{ id: "r1", name: "筑基", order: 1 }],
    })
    expect(bp.powerSystems?.[0]?.name).toBe("修仙改")
    bp = removePowerSystemInBlueprint(bp, "ps1")
    expect(bp.powerSystems).toHaveLength(1)
    bp = removePowerSystemInBlueprint(bp, "ps2")
    expect(bp.powerSystems).toBeUndefined()
    expect(removePowerSystemInBlueprint(bp, "missing").powerSystems).toBeUndefined()

    // entryMeta CRUD
    expect(getEntryMetaFromBlueprint(bp, "geography", "青石镇")).toBeUndefined()
    bp = updateEntryMetaInBlueprint(bp, "geography", "青石镇", {
      tier: "core",
      summary: " 起点 ",
      sourceChapter: 1,
      quote: " 第一章 ",
    })
    bp = updateEntryMetaInBlueprint(bp, "geography", "云海", {
      tier: "background",
      sourceChapter: 0,
    })
    expect(getEntryMetaFromBlueprint(bp, "geography", "青石镇")).toEqual({
      tier: "core",
      summary: "起点",
      sourceChapter: 1,
      quote: "第一章",
    })
    expect(getEntryMetaFromBlueprint(bp, "geography", "云海")).toEqual({ tier: "background" })
    // 清除单条保留剩余，再清至空删除 entryMeta
    bp = updateEntryMetaInBlueprint(bp, "geography", "青石镇", { tier: "common" })
    expect(bp.entryMeta).toBeTruthy()
    bp = updateEntryMetaInBlueprint(bp, "geography", "云海", null)
    expect(bp.entryMeta).toBeUndefined()
    expect(updateEntryMetaInBlueprint(bp, "geography", "云海", null).entryMeta).toBeUndefined()

    // locations + cycle detection + delete promotion
    const locList = [
      { id: "a", name: "九州" },
      { id: "b", name: "青州", parentId: "a" },
      { id: "c", name: "玄霜峰", parentId: "b" },
    ]
    expect(wouldCreateLocationCycle(locList, "a", undefined)).toBe(false)
    expect(wouldCreateLocationCycle(locList, "a", "a")).toBe(true)
    expect(wouldCreateLocationCycle(locList, "a", "c")).toBe(true)
    expect(wouldCreateLocationCycle(locList, "c", "a")).toBe(false)
    expect(wouldCreateLocationCycle(locList, "c", "missing")).toBe(false)

    // 空 id/name 直接忽略
    expect(upsertLocationInBlueprint(bp, { id: " ", name: "空" }).locations).toBeUndefined()
    bp = upsertLocationInBlueprint(bp, {
      id: "a",
      name: "九州",
      regionType: "continent",
      faction: "天朝",
      travelNote: "十日",
      climateOrFeature: "广袤",
    })
    bp = upsertLocationInBlueprint(bp, { id: "b", name: "青州", parentId: "a", regionType: "region" })
    bp = upsertLocationInBlueprint(bp, { id: "c", name: "玄霜峰", parentId: "b", regionType: "sect" })
    // 尝试将 a 的父级设为 c（成环）或不存在 id -> 自动剥离 parentId
    bp = upsertLocationInBlueprint(bp, { id: "a", name: "九州大陆", parentId: "c" })
    expect(bp.locations?.find((l) => l.id === "a")).toEqual({ id: "a", name: "九州大陆" })
    // 删除中层 b -> 子节点 c 自动上移挂接到祖父 a
    bp = removeLocationInBlueprint(bp, "b")
    expect(bp.locations?.find((l) => l.id === "c")?.parentId).toBe("a")
    // 删除根节点 a -> c 变为根节点（无 parentId）
    bp = removeLocationInBlueprint(bp, "a")
    expect(bp.locations?.find((l) => l.id === "c")?.parentId).toBeUndefined()
    bp = removeLocationInBlueprint(bp, "c")
    expect(bp.locations).toBeUndefined()
    expect(removeLocationInBlueprint(bp, "missing").locations).toBeUndefined()

    // planes CRUD
    expect(upsertPlaneInBlueprint(bp, { id: " ", name: "x", ruleOverride: "y" }).planes).toBeUndefined()
    bp = upsertPlaneInBlueprint(bp, {
      id: "pl1",
      name: "太虚",
      ruleOverride: "禁飞",
      entryCondition: "月圆",
      timeRatio: "3:1",
      riskNote: "高危",
    })
    bp = upsertPlaneInBlueprint(bp, { id: "pl2", name: "灵境", ruleOverride: "倍增" })
    bp = upsertPlaneInBlueprint(bp, { id: "pl1", name: "太虚改", ruleOverride: "禁元婴" })
    expect(bp.planes?.[0]?.name).toBe("太虚改")
    bp = removePlaneInBlueprint(bp, "pl1")
    expect(bp.planes).toHaveLength(1)
    bp = removePlaneInBlueprint(bp, "pl2")
    expect(bp.planes).toBeUndefined()
    expect(removePlaneInBlueprint(bp, "missing").planes).toBeUndefined()

    // collectUnlistedCastLocations
    const bpWithLoc = upsertLocationInBlueprint(bp, { id: "l1", name: "QingZhou" })
    expect(
      collectUnlistedCastLocations(bpWithLoc, [
        { location: "qingzhou" },
        { location: "寒鸦谷" },
        { location: " 寒鸦谷 " },
        { location: "" },
        { location: null },
        {},
      ]),
    ).toEqual(["寒鸦谷"])
    expect(collectUnlistedCastLocations(bp, [{ location: "落霞峰" }])).toEqual(["落霞峰"])

    // computeWorldBlueprintStats
    expect(computeWorldBlueprintStats(null)).toEqual({
      axiomsCount: 0,
      hardBlockAxiomsCount: 0,
      powerSystemsCount: 0,
      totalRanksCount: 0,
      locationsCount: 0,
      planesCount: 0,
      coreEntryCount: 0,
      backgroundEntryCount: 0,
      estimatedPromptChars: 0,
    })
    expect(computeWorldBlueprintStats({ version: "1.0", worldType: "简", layers: {} })).toMatchObject({
      axiomsCount: 0,
      powerSystemsCount: 0,
      locationsCount: 0,
      planesCount: 0,
      coreEntryCount: 0,
      backgroundEntryCount: 0,
    })
    const richStats = computeWorldBlueprintStats(
      makeBlueprint({
        axiomsStructured: [
          { id: "a1", title: "禁", statement: "禁枪", authority: "fiction_overrides_reality", enforcement: "hard_block" },
          { id: "a2", title: "提", statement: "提示", authority: "reality_baseline", enforcement: "prompt_only" },
        ],
        powerSystems: [
          { id: "p1", name: "修", direction: "ascending", ranks: [{ id: "r1", name: "炼气", order: 1 }] },
          { id: "p2", name: "空", direction: "ascending", ranks: undefined as unknown as [] },
        ],
        locations: [{ id: "l1", name: "青州" }],
        planes: [{ id: "pl1", name: "太虚", ruleOverride: "禁飞" }],
        entryMeta: {
          [worldEntryMetaKey("geography", "青石镇")]: { tier: "core" },
          [worldEntryMetaKey("geography", "云海")]: { tier: "background" },
        },
      }),
    )
    expect(richStats).toMatchObject({
      axiomsCount: 2,
      hardBlockAxiomsCount: 1,
      powerSystemsCount: 2,
      totalRanksCount: 1,
      locationsCount: 1,
      planesCount: 1,
      coreEntryCount: 1,
      backgroundEntryCount: 1,
    })
    expect(richStats.estimatedPromptChars).toBeGreaterThan(0)

    // buildWorldLibraryMutations: 全部 17 个回调均透传至 persistBlueprint
    const persisted: WorldBlueprint[] = []
    const mutations = buildWorldLibraryMutations(makeBlueprint(), async (next) => {
      persisted.push(next)
      return true
    })
    await mutations.onSaveWorldType("科幻")
    await mutations.onAddEntry("factions", "青云宗")
    await mutations.onUpdateEntry("geography", 0, "白石镇")
    await mutations.onDeleteEntry("geography", 0)
    await mutations.onUpdateEntryMeta("geography", "青石镇", { tier: "core" })
    await mutations.onSaveRealityPolicy({ mode: "fantasy", conflictPriority: "setting_first" })
    await mutations.onUpsertAxiom({
      id: "a1",
      title: "t",
      statement: "s",
      authority: "fiction_overrides_reality",
      enforcement: "prompt_only",
    })
    await mutations.onRemoveAxiom("a1")
    await mutations.onUpsertPowerSystem({
      id: "p1",
      name: "修仙",
      direction: "ascending",
      ranks: [{ id: "r1", name: "炼气", order: 1 }],
    })
    await mutations.onRemovePowerSystem("p1")
    await mutations.onUpsertLocation({ id: "l1", name: "青州" })
    await mutations.onRemoveLocation("l1")
    await mutations.onUpsertPlane({ id: "pl1", name: "太虚", ruleOverride: "禁飞" })
    await mutations.onRemovePlane("pl1")
    await mutations.onAddCrossRef({ from: "axioms", to: "geography", term: "青石镇" })
    await mutations.onUpdateCrossRef(0, { from: "magicSystem", to: "geography", term: "云海" })
    await mutations.onDeleteCrossRef(0)
    expect(persisted).toHaveLength(17)
  })
})

describe("world-library-widgets 覆盖率测试", () => {
  afterEach(cleanup)

  it("WorldLibraryEmptySeedCard：Seed/Empty 触发、saving 态 spinner 区分与 saveError 提示", async () => {
    const onCreateSeed = vi.fn(async () => undefined)
    const { rerender } = render(
      <WorldLibraryEmptySeedCard saving={false} saveError={null} onCreateSeed={onCreateSeed} />,
    )

    fireEvent.change(screen.getByTestId("world-library-seed-world-type-input"), { target: { value: "蒸汽朋克" } })
    fireEvent.click(screen.getByTestId("world-library-empty-create-btn"))
    expect(onCreateSeed).toHaveBeenCalledWith("蒸汽朋克", "empty")

    // saving=true 时 empty 按钮展示 saving 文案
    rerender(
      <WorldLibraryEmptySeedCard saving={true} saveError="disk-full" onCreateSeed={onCreateSeed} />,
    )
    expect(screen.getByTestId("world-library-empty-create-btn").textContent).toContain("novel.worldLibrary.saving")
    expect(screen.getByTestId("world-library-save-error").textContent).toContain("disk-full")

    // saving 恢复 false 后触发 seed 模式再进入 saving=true
    rerender(<WorldLibraryEmptySeedCard saving={false} saveError={null} onCreateSeed={onCreateSeed} />)
    fireEvent.click(screen.getByTestId("world-library-seed-create-btn"))
    expect(onCreateSeed).toHaveBeenLastCalledWith("蒸汽朋克", "seed")
    rerender(<WorldLibraryEmptySeedCard saving={true} saveError={null} onCreateSeed={onCreateSeed} />)
    expect(screen.getByTestId("world-library-seed-create-btn").textContent).toContain("novel.worldLibrary.saving")
  })

  it("WorldLibraryErrorPanel：非损坏重试、损坏两步确认、Escape 守卫、saving 态与 saveError", () => {
    const onRequestCorruptReset = vi.fn()
    const onCancelCorruptReset = vi.fn()
    const onConfirmCorruptReset = vi.fn(async () => undefined)
    const onRetry = vi.fn()

    const { rerender } = render(
      <WorldLibraryErrorPanel
        error="io-timeout"
        isCorrupt={false}
        saving={false}
        saveError={null}
        resetConfirmPending={false}
        onRequestCorruptReset={onRequestCorruptReset}
        onCancelCorruptReset={onCancelCorruptReset}
        onConfirmCorruptReset={onConfirmCorruptReset}
        onRetry={onRetry}
      />,
    )
    fireEvent.click(screen.getByTestId("world-library-retry-btn"))
    expect(onRetry).toHaveBeenCalledTimes(1)

    // 损坏态第一步
    rerender(
      <WorldLibraryErrorPanel
        error="json-broken"
        isCorrupt={true}
        saving={false}
        saveError="write-err"
        resetConfirmPending={false}
        onRequestCorruptReset={onRequestCorruptReset}
        onCancelCorruptReset={onCancelCorruptReset}
        onConfirmCorruptReset={onConfirmCorruptReset}
        onRetry={onRetry}
      />,
    )
    expect(screen.getByTestId("world-library-save-error").textContent).toContain("write-err")
    fireEvent.click(screen.getByTestId("world-library-corrupt-reset-btn"))
    expect(onRequestCorruptReset).toHaveBeenCalledTimes(1)

    // 损坏态第二步：Escape 取消、saving=true 时 Escape 不触发、取消/确认按钮
    rerender(
      <WorldLibraryErrorPanel
        error="json-broken"
        isCorrupt={true}
        saving={false}
        saveError={null}
        resetConfirmPending={true}
        onRequestCorruptReset={onRequestCorruptReset}
        onCancelCorruptReset={onCancelCorruptReset}
        onConfirmCorruptReset={onConfirmCorruptReset}
        onRetry={onRetry}
      />,
    )
    fireEvent.keyDown(screen.getByTestId("world-library-corrupt-reset-confirm-box"), { key: "Enter" })
    fireEvent.keyDown(screen.getByTestId("world-library-corrupt-reset-confirm-box"), { key: "Escape" })
    expect(onCancelCorruptReset).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("world-library-corrupt-reset-cancel-btn"))
    expect(onCancelCorruptReset).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByTestId("world-library-corrupt-reset-confirm-btn"))
    expect(onConfirmCorruptReset).toHaveBeenCalledTimes(1)

    rerender(
      <WorldLibraryErrorPanel
        error="json-broken"
        isCorrupt={true}
        saving={true}
        saveError={null}
        resetConfirmPending={true}
        onRequestCorruptReset={onRequestCorruptReset}
        onCancelCorruptReset={onCancelCorruptReset}
        onConfirmCorruptReset={onConfirmCorruptReset}
        onRetry={onRetry}
      />,
    )
    fireEvent.keyDown(screen.getByTestId("world-library-corrupt-reset-confirm-box"), { key: "Escape" })
    expect(onCancelCorruptReset).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId("world-library-corrupt-reset-confirm-btn").textContent).toContain("novel.worldLibrary.saving")
  })

  it("WorldTypeSummaryEditor：空类型 N/A、校验错误清除、Escape/取消按钮、saving 态与返回 false 保持编辑", async () => {
    const onSaveWorldType = vi.fn(async () => true)
    const { rerender } = render(
      <WorldTypeSummaryEditor worldType="" saving={false} resetKey="p1" onSaveWorldType={onSaveWorldType} />,
    )
    expect(screen.getByTestId("world-library-world-type").textContent).toContain("novel.worldLibrary.na")

    fireEvent.click(screen.getByTestId("world-library-edit-world-type-btn"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-world-type-save-btn"))
    })
    expect(screen.getByTestId("world-library-world-type-error")).toBeTruthy()

    // 输入清除校验错误；onSave 返回 false 保持编辑
    fireEvent.change(screen.getByTestId("world-library-world-type-input"), { target: { value: "西幻" } })
    expect(screen.queryByTestId("world-library-world-type-error")).toBeNull()
    onSaveWorldType.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-world-type-save-btn"))
    })
    expect(screen.getByTestId("world-library-world-type-input")).toBeTruthy()

    // saving=true 下 Escape 忽略；saving=false 下 Escape 退出
    rerender(
      <WorldTypeSummaryEditor worldType="" saving={true} resetKey="p1" onSaveWorldType={onSaveWorldType} />,
    )
    fireEvent.keyDown(screen.getByTestId("world-library-world-type-input"), { key: "Escape" })
    expect(screen.getByTestId("world-library-world-type-input")).toBeTruthy()

    rerender(
      <WorldTypeSummaryEditor worldType="" saving={false} resetKey="p1" onSaveWorldType={onSaveWorldType} />,
    )
    fireEvent.keyDown(screen.getByTestId("world-library-world-type-input"), { key: "Escape" })
    expect(screen.queryByTestId("world-library-world-type-input")).toBeNull()

    // 点编辑再点取消按钮；随后再次编辑并保存成功退出编辑态
    fireEvent.click(screen.getByTestId("world-library-edit-world-type-btn"))
    fireEvent.click(screen.getByTestId("world-library-world-type-cancel-btn"))
    expect(screen.queryByTestId("world-library-world-type-input")).toBeNull()

    fireEvent.click(screen.getByTestId("world-library-edit-world-type-btn"))
    fireEvent.change(screen.getByTestId("world-library-world-type-input"), { target: { value: "东方仙侠" } })
    onSaveWorldType.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-world-type-save-btn"))
    })
    expect(onSaveWorldType).toHaveBeenLastCalledWith("东方仙侠")
    expect(screen.queryByTestId("world-library-world-type-input")).toBeNull()
  })

  it("WorldLayersEditorTable：>12 条展开折叠、增改删条目、Codex-Lite 元数据编辑/取消/Escape 与状态重置", async () => {
    const manyGeo = Array.from({ length: 14 }, (_, i) => `地点${i + 1}`)
    const bp = makeBlueprint({
      layers: { geography: manyGeo, magicSystem: ["灵脉"] },
      entryMeta: {
        [worldEntryMetaKey("geography", "地点1")]: {
          tier: "core",
          summary: "都城",
          sourceChapter: 2,
          quote: "王都所在",
        },
        [worldEntryMetaKey("geography", "地点2")]: {
          tier: "background",
        },
      },
    })
    const onAddEntry = vi.fn(async () => true)
    const onUpdateEntry = vi.fn(async () => true)
    const onDeleteEntry = vi.fn(async () => true)
    const onUpdateEntryMeta = vi.fn(async () => true)

    const { rerender } = render(
      <WorldLayersEditorTable
        blueprint={bp}
        saving={false}
        resetKey="k1"
        visibleLayers={["geography", "magicSystem", "axioms"]}
        onAddEntry={onAddEntry}
        onUpdateEntry={onUpdateEntry}
        onDeleteEntry={onDeleteEntry}
        onUpdateEntryMeta={onUpdateEntryMeta}
      />,
    )

    // 折叠默认显示 12 条 -> 点击展开显示全部 14 条 -> 再折叠回 12 条
    expect(screen.getAllByTestId(/world-library-entry-geography-/)).toHaveLength(12)
    fireEvent.click(screen.getByRole("button", { name: /showAllEntries/ }))
    expect(screen.getAllByTestId(/world-library-entry-geography-/)).toHaveLength(14)
    fireEvent.click(screen.getByRole("button", { name: "novel.worldLibrary.collapseEntries" }))
    expect(screen.getAllByTestId(/world-library-entry-geography-/)).toHaveLength(12)

    // 校验 core/background/chapter/summary 徽标渲染
    expect(screen.getByTestId("world-library-entry-tier-geography-0").textContent).toBe(
      "novel.worldLibrary.entryMeta.tierCore",
    )
    expect(screen.getByTestId("world-library-entry-summary-geography-0").textContent).toBe("都城")
    expect(screen.getByTestId("world-library-entry-tier-geography-1").textContent).toBe(
      "novel.worldLibrary.entryMeta.tierBackground",
    )

    // 新增：空白错误 -> 输入清错误 -> Escape 取消 -> 再次打开点取消 -> 返回 false 保持
    fireEvent.click(screen.getByTestId("world-library-add-entry-btn-axioms"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-add-entry-submit-axioms"))
    })
    expect(screen.getByTestId("world-library-entry-form-error")).toBeTruthy()
    fireEvent.change(screen.getByTestId("world-library-add-entry-input-axioms"), { target: { value: "新法则" } })
    expect(screen.queryByTestId("world-library-entry-form-error")).toBeNull()
    fireEvent.keyDown(screen.getByTestId("world-library-add-row-axioms"), { key: "Escape" })
    expect(screen.queryByTestId("world-library-add-row-axioms")).toBeNull()

    fireEvent.click(screen.getByTestId("world-library-add-entry-btn-axioms"))
    fireEvent.click(screen.getByTestId("world-library-add-entry-cancel-axioms"))
    expect(screen.queryByTestId("world-library-add-row-axioms")).toBeNull()

    fireEvent.click(screen.getByTestId("world-library-add-entry-btn-axioms"))
    fireEvent.change(screen.getByTestId("world-library-add-entry-input-axioms"), { target: { value: "新法则" } })
    onAddEntry.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-add-entry-submit-axioms"))
    })
    expect(screen.getByTestId("world-library-add-row-axioms")).toBeTruthy()
    onAddEntry.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-add-entry-submit-axioms"))
    })
    expect(screen.queryByTestId("world-library-add-row-axioms")).toBeNull()

    // 编辑条目文本：重复错误 -> 输入清错误 -> Escape 取消 -> 再编辑点取消 -> 保存返回 false 后返回 true
    fireEvent.click(screen.getByTestId("world-library-edit-entry-geography-0"))
    fireEvent.change(screen.getByTestId("world-library-entry-input-geography-0"), { target: { value: "地点2" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-entry-save-geography-0"))
    })
    expect(screen.getByTestId("world-library-entry-form-error")).toBeTruthy()
    fireEvent.change(screen.getByTestId("world-library-entry-input-geography-0"), { target: { value: "新地点1" } })
    expect(screen.queryByTestId("world-library-entry-form-error")).toBeNull()
    fireEvent.keyDown(screen.getByTestId("world-library-entry-input-geography-0"), { key: "Enter" })
    fireEvent.keyDown(screen.getByTestId("world-library-entry-input-geography-0"), { key: "Escape" })
    expect(screen.queryByTestId("world-library-entry-input-geography-0")).toBeNull()

    fireEvent.click(screen.getByTestId("world-library-edit-entry-geography-0"))
    fireEvent.click(screen.getByTestId("world-library-entry-cancel-geography-0"))
    expect(screen.queryByTestId("world-library-entry-input-geography-0")).toBeNull()

    fireEvent.click(screen.getByTestId("world-library-edit-entry-geography-0"))
    onUpdateEntry.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-entry-save-geography-0"))
    })
    expect(screen.getByTestId("world-library-entry-input-geography-0")).toBeTruthy()
    onUpdateEntry.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-entry-save-geography-0"))
    })
    expect(screen.queryByTestId("world-library-entry-input-geography-0")).toBeNull()

    // 同层正在编辑文本时删除另一条（先 false 后 true）-> 自动关闭编辑态与确认弹窗
    fireEvent.click(screen.getByTestId("world-library-edit-entry-geography-0"))
    fireEvent.click(screen.getByTestId("world-library-delete-entry-geography-1"))
    onDeleteEntry.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-confirm-delete-entry-geography-1"))
    })
    expect(screen.queryByTestId("world-library-entry-input-geography-0")).toBeNull()
    expect(screen.getByRole("alertdialog")).toBeTruthy()
    onDeleteEntry.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-confirm-delete-entry-geography-1"))
    })
    expect(screen.queryByRole("alertdialog")).toBeNull()

    // 元数据编辑：chapter/summary/quote 保留与空章号提交、Escape/取消、保存返回 false 与 true、同层删除关闭 metaTarget
    fireEvent.click(screen.getByTestId("world-library-entry-meta-btn-geography-0"))
    fireEvent.change(screen.getByTestId("world-library-entry-meta-chapter-geography-0"), { target: { value: "5" } })
    fireEvent.change(screen.getByTestId("world-library-entry-meta-tier-geography-0"), { target: { value: "common" } })
    fireEvent.change(screen.getByTestId("world-library-entry-meta-summary-geography-0"), { target: { value: " 摘要 " } })
    onUpdateEntryMeta.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-entry-meta-save-geography-0"))
    })
    expect(onUpdateEntryMeta).toHaveBeenLastCalledWith("geography", "地点1", {
      tier: "common",
      summary: "摘要",
      sourceChapter: 5,
      quote: "王都所在",
    })
    expect(screen.getByTestId("world-library-entry-meta-form-geography-0")).toBeTruthy()

    // 清空 summary/chapter 并保存成功关闭
    fireEvent.change(screen.getByTestId("world-library-entry-meta-chapter-geography-0"), { target: { value: "" } })
    fireEvent.change(screen.getByTestId("world-library-entry-meta-summary-geography-0"), { target: { value: "  " } })
    onUpdateEntryMeta.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-entry-meta-save-geography-0"))
    })
    expect(screen.queryByTestId("world-library-entry-meta-form-geography-0")).toBeNull()

    // 再次打开元数据编辑后触发 Escape 与取消，以及同层删除清理 metaTarget
    fireEvent.click(screen.getByTestId("world-library-entry-meta-btn-geography-2"))
    fireEvent.keyDown(screen.getByTestId("world-library-entry-meta-form-geography-2"), { key: "Enter" })
    fireEvent.keyDown(screen.getByTestId("world-library-entry-meta-form-geography-2"), { key: "Escape" })
    expect(screen.queryByTestId("world-library-entry-meta-form-geography-2")).toBeNull()

    fireEvent.click(screen.getByTestId("world-library-entry-meta-btn-geography-2"))
    fireEvent.click(screen.getByTestId("world-library-entry-meta-cancel-geography-2"))
    expect(screen.queryByTestId("world-library-entry-meta-form-geography-2")).toBeNull()

    fireEvent.click(screen.getByTestId("world-library-entry-meta-btn-geography-2"))
    fireEvent.click(screen.getByTestId("world-library-delete-entry-geography-2"))
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "novel.worldLibrary.cancel" }))
    fireEvent.click(screen.getByTestId("world-library-delete-entry-geography-2"))
    onDeleteEntry.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-confirm-delete-entry-geography-2"))
    })
    expect(screen.queryByTestId("world-library-entry-meta-form-geography-2")).toBeNull()

    // 不传 visibleLayers 且不传 onUpdateEntryMeta：渲染全 13 层且隐藏元数据按钮
    rerender(
      <WorldLayersEditorTable
        blueprint={bp}
        saving={false}
        resetKey="k2"
        onAddEntry={onAddEntry}
        onUpdateEntry={onUpdateEntry}
        onDeleteEntry={onDeleteEntry}
      />,
    )
    expect(screen.queryByTestId("world-library-entry-meta-btn-geography-0")).toBeNull()
    expect(screen.getByTestId("world-library-layer-factions")).toBeTruthy()
  })
})

describe("world-cross-refs-section 覆盖率测试", () => {
  afterEach(cleanup)

  it("InlineDeleteConfirmChip：Escape（含 saving 守卫）、确认与取消", () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    const { rerender } = render(
      <InlineDeleteConfirmChip
        ariaLabel="confirm"
        confirmTestId="chip-confirm"
        saving={false}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    )
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Enter" })
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" })
    expect(onCancel).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("chip-confirm"))
    expect(onConfirm).toHaveBeenCalledTimes(1)

    rerender(
      <InlineDeleteConfirmChip
        ariaLabel="confirm"
        confirmTestId="chip-confirm"
        saving={true}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    )
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it("WorldCrossRefsSection：双向跳转、重复/空值校验、表单取消/Escape、新增/编辑/删除及 resetKey 重置", async () => {
    const onAddCrossRef = vi.fn(async () => true)
    const onUpdateCrossRef = vi.fn(async () => true)
    const onDeleteCrossRef = vi.fn(async () => true)
    const onJumpToLayer = vi.fn()

    const { rerender } = render(
      <WorldCrossRefsSection
        blueprint={makeBlueprint()}
        saving={false}
        resetKey="r1"
        onAddCrossRef={onAddCrossRef}
        onUpdateCrossRef={onUpdateCrossRef}
        onDeleteCrossRef={onDeleteCrossRef}
        onJumpToLayer={onJumpToLayer}
      />,
    )

    // 双向跳转按钮
    fireEvent.click(screen.getByTestId("world-library-crossref-jump-from-0"))
    fireEvent.click(screen.getByTestId("world-library-crossref-jump-to-0"))
    expect(onJumpToLayer).toHaveBeenNthCalledWith(1, "magicSystem")
    expect(onJumpToLayer).toHaveBeenNthCalledWith(2, "geography")

    // 新增重复校验 -> 修改输入清错 -> Escape 关闭 -> 点取消关闭
    fireEvent.click(screen.getByTestId("world-library-add-crossref-btn"))
    fireEvent.change(screen.getByTestId("world-library-crossref-term-input"), { target: { value: "灵脉" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-crossref-save-btn"))
    })
    expect(screen.getByTestId("world-library-crossref-error").textContent).toContain("crossRefDuplicate")

    fireEvent.change(screen.getByTestId("world-library-crossref-term-input"), { target: { value: "云海" } })
    expect(screen.queryByTestId("world-library-crossref-error")).toBeNull()
    fireEvent.keyDown(screen.getByTestId("world-library-crossref-form"), { key: "Enter" })
    fireEvent.keyDown(screen.getByTestId("world-library-crossref-form"), { key: "Escape" })
    expect(screen.queryByTestId("world-library-crossref-form")).toBeNull()

    fireEvent.click(screen.getByTestId("world-library-add-crossref-btn"))
    fireEvent.change(screen.getByTestId("world-library-crossref-from-select"), { target: { value: "cultures" } })
    fireEvent.change(screen.getByTestId("world-library-crossref-to-select"), { target: { value: "axioms" } })
    fireEvent.change(screen.getByTestId("world-library-crossref-term-input"), { target: { value: "礼制" } })
    onAddCrossRef.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-crossref-save-btn"))
    })
    expect(screen.getByTestId("world-library-crossref-form")).toBeTruthy()
    onAddCrossRef.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-crossref-save-btn"))
    })
    expect(screen.queryByTestId("world-library-crossref-form")).toBeNull()

    fireEvent.click(screen.getByTestId("world-library-add-crossref-btn"))
    fireEvent.click(screen.getByTestId("world-library-crossref-cancel-btn"))
    expect(screen.queryByTestId("world-library-crossref-form")).toBeNull()

    // 编辑提交（返回 true）
    fireEvent.click(screen.getByTestId("world-library-edit-crossref-0"))
    fireEvent.change(screen.getByTestId("world-library-crossref-term-input"), { target: { value: "玄脉" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-crossref-save-btn"))
    })
    expect(onUpdateCrossRef).toHaveBeenCalledWith(0, { from: "magicSystem", to: "geography", term: "玄脉" })
    expect(screen.queryByTestId("world-library-crossref-form")).toBeNull()

    // 删除取消与确认（false 后 true）
    fireEvent.click(screen.getByTestId("world-library-delete-crossref-0"))
    fireEvent.click(screen.getByRole("button", { name: "novel.worldLibrary.cancel" }))
    expect(screen.queryByRole("alertdialog")).toBeNull()

    fireEvent.click(screen.getByTestId("world-library-delete-crossref-0"))
    onDeleteCrossRef.mockResolvedValueOnce(false)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-confirm-delete-crossref-0"))
    })
    expect(screen.getByRole("alertdialog")).toBeTruthy()

    onDeleteCrossRef.mockResolvedValueOnce(true)
    await act(async () => {
      fireEvent.click(screen.getByTestId("world-library-confirm-delete-crossref-0"))
    })
    expect(screen.queryByRole("alertdialog")).toBeNull()

    // 无 onJumpToLayer 且有条目 -> 不渲染跳转按钮；随后 crossRefs 为 undefined -> 空态
    rerender(
      <WorldCrossRefsSection
        blueprint={makeBlueprint()}
        saving={false}
        resetKey="r1b"
        onAddCrossRef={onAddCrossRef}
        onUpdateCrossRef={onUpdateCrossRef}
        onDeleteCrossRef={onDeleteCrossRef}
      />,
    )
    expect(screen.queryByTestId("world-library-crossref-jump-from-0")).toBeNull()

    rerender(
      <WorldCrossRefsSection
        blueprint={makeBlueprint({ crossRefs: undefined })}
        saving={false}
        resetKey="r2"
        onAddCrossRef={onAddCrossRef}
        onUpdateCrossRef={onUpdateCrossRef}
        onDeleteCrossRef={onDeleteCrossRef}
      />,
    )
    expect(screen.getByTestId("world-library-crossrefs-empty")).toBeTruthy()
  })
})

describe("world-topology-canvas 覆盖率测试", () => {
  const originalRO = globalThis.ResizeObserver

  beforeEach(() => {
    flowSpy.lastProps = null
    themeState.palette = {
      isDark: false,
      primary: "#2563eb",
      foreground: "#111827",
      card: "#ffffff",
      border: "#e5e7eb",
    }
  })

  afterEach(() => {
    globalThis.ResizeObserver = originalRO
    vi.restoreAllMocks()
    cleanup()
  })

  it("buildWorldTopologyGraph 生成 13 个确定性坐标节点与交叉引用边（含空 crossRefs）", () => {
    const t = (k: string) => k
    const g1 = buildWorldTopologyGraph(makeBlueprint(), t)
    expect(g1.nodes).toHaveLength(13)
    expect(g1.edges).toHaveLength(1)
    expect(g1.nodes.find((n) => n.id === "geography")?.data.crossRefDegree).toBe(1)
    expect(g1.nodes.find((n) => n.id === "geography")?.data.previewItems).toEqual(["青石镇", "云海"])

    const g2 = buildWorldTopologyGraph(makeBlueprint({ crossRefs: undefined }), t)
    expect(g2.edges).toHaveLength(0)
    expect(g2.nodes.every((n) => n.data.crossRefDegree === 0)).toBe(true)
  })

  it("无 ResizeObserver 时降级为静态网格卡片并支持节点点击与管理引用跳转", () => {
    globalThis.ResizeObserver = undefined as unknown as typeof ResizeObserver
    const onSelectSection = vi.fn()

    render(
      <WorldTopologySection
        blueprint={makeBlueprint()}
        onSelectSection={onSelectSection}
      />,
    )
    expect(screen.getByTestId("world-topology-fallback")).toBeTruthy()
    expect(screen.queryByTestId("world-topology-toggle-mode")).toBeNull()

    fireEvent.click(screen.getByTestId("world-topology-node-geography"))
    expect(onSelectSection).toHaveBeenCalledWith("nature-geo")

    fireEvent.click(screen.getByTestId("world-topology-manage-refs-btn"))
    expect(onSelectSection).toHaveBeenCalledWith("people-relations")
  })

  it("具备 ResizeObserver 时渲染 ReactFlow 画布、暗色/紧凑模式、节点点击与窄屏卡片/画布切换", () => {
    let roCallback: ResizeObserverCallback | null = null
    const disconnectSpy = vi.fn()
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb
      }
      observe() {
        return undefined
      }
      unobserve() {
        return undefined
      }
      disconnect() {
        disconnectSpy()
      }
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 900,
      height: 500,
      top: 0,
      left: 0,
      bottom: 500,
      right: 900,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    themeState.palette = { ...themeState.palette, isDark: true }
    const onSelectSection = vi.fn()

    const { rerender, unmount } = render(
      <WorldTopologySection
        blueprint={makeBlueprint()}
        onSelectSection={onSelectSection}
        compact={true}
      />,
    )

    // 宽屏直接启用画布，compact=true + dark 主题
    const canvas = screen.getByTestId("world-topology-canvas")
    expect(canvas.className).toContain("h-[360px]")
    expect(screen.getByTestId("mock-react-flow").getAttribute("data-theme-class")).toBe("dark")
    // 节点卡片覆盖 selected/emptyRequired/filled/optional-empty 与 linkBadge/previewItems
    expect(screen.getByTestId("world-topology-node-axioms").className).toContain("ring-2")
    expect(screen.getByTestId("world-topology-node-background").className).toContain("border-warning")
    expect(screen.getByTestId("world-topology-node-geography").textContent).toContain("linkBadge")
    expect(screen.getByTestId("world-topology-node-geography").textContent).toContain("青石镇")
    expect(screen.getByTestId("world-topology-node-technology").className).toContain("border-dashed")

    // 点击画布节点触发 onSelectSection；无 groupId 的节点不触发
    fireEvent.click(screen.getByTestId("mock-flow-wrapper-geography"))
    expect(onSelectSection).toHaveBeenCalledWith("nature-geo")
    flowSpy.lastProps?.onNodeClick?.({}, { id: "ghost", data: {} })
    expect(onSelectSection).toHaveBeenCalledTimes(1)

    // 触发 ResizeObserver 回调变窄（width = 400 < 560）以及 width = 0 忽略分支
    act(() => {
      roCallback?.([{ contentRect: { width: 0 } } as ResizeObserverEntry], {} as ResizeObserver)
      roCallback?.([{ contentRect: { width: 400 } } as ResizeObserverEntry], {} as ResizeObserver)
    })
    expect(screen.getByTestId("world-topology-fallback")).toBeTruthy()
    const toggleBtn = screen.getByTestId("world-topology-toggle-mode")
    expect(toggleBtn.textContent).toContain("showInteractiveGraph")

    // 窄屏强制切回交互画布（light 主题 + compact=false）
    themeState.palette = { ...themeState.palette, isDark: false }
    rerender(
      <WorldTopologySection
        blueprint={makeBlueprint({ crossRefs: undefined })}
        onSelectSection={onSelectSection}
        compact={false}
      />,
    )
    fireEvent.click(screen.getByTestId("world-topology-toggle-mode"))
    expect(screen.getByTestId("world-topology-canvas").className).toContain("h-[420px]")
    expect(screen.getByTestId("mock-react-flow").getAttribute("data-theme-class")).toBe("light")
    expect(screen.getByTestId("world-topology-toggle-mode").textContent).toContain("showCardGrid")

    // 再切回卡片网格并验证卸载时断开 ResizeObserver
    fireEvent.click(screen.getByTestId("world-topology-toggle-mode"))
    expect(screen.getByTestId("world-topology-fallback")).toBeTruthy()
    unmount()
    expect(disconnectSpy).toHaveBeenCalledTimes(1)

    // 初始容器宽度为 0（getBoundingClientRect 返回 0）时保持流式画布且不置 containerWidth
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 0,
      height: 0,
      top: 0,
      left: 0,
      bottom: 0,
      right: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    render(<WorldTopologySection blueprint={makeBlueprint()} onSelectSection={onSelectSection} />)
    expect(screen.getByTestId("world-topology-canvas")).toBeTruthy()
  })
})
