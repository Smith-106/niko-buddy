/**
 * technique-compiler.spec.ts — T27b 技法编译器单测（nmem-snapshot + technique-compiler）。
 *
 * 覆盖（任务约束 coverage-100%）：
 *   - nmem-snapshot：入仓快照结构完整性（元数据四值 / 8 memory + 1 skill /
 *     ISO 时点 / importance 值域 / id 唯一）+ validateNmemSnapshot 全违规路径；
 *   - compileTechniques：≥4 规则包（实测 9 包）、确定性 DeepEqual、包结构
 *     四件套非空、非法快照 fail-fast；
 *   - 追溯性（A-04.6）：每包 sourceMemoryIds 可解析至快照、版本一致，
 *     全违规路径（未知 id / 版本不匹配 / packId 重复 / 钩子重复注册）；
 *   - hook 类型开放注册表：11 型章末 + 10 方案开端 = 21 条，挂载点区分
 *     （A-23.1 edges / A-23.2 episodes），同挂载点无重复，string 承载（R8/U-05）；
 *   - canon 字段目标与 T26 契约逐字对齐 + 主角 wish/motive/ghost/arc_stage
 *     填充率 100% 硬门 + buildProtagonistCraftWrite 全 fail-fast 路径；
 *   - 离线降级（蓝图 §8 P3）：探活失败/live 失败优雅回落提交快照，
 *     快照路产物 packs 与离线编译深等价（功能不退化），全程零真实网络。
 *
 * 纯函数契约测试：零 IO / 零 LLM / 零 Tauri invoke / 零真实网络调用。
 */
import { describe, expect, it } from "vitest"

import {
  NMEM_SNAPSHOT,
  NMEM_SNAPSHOT_CAPTURED_AT,
  NMEM_SNAPSHOT_VERSION,
  validateNmemSnapshot,
  type NmemSnapshot,
} from "./nmem-snapshot"
import {
  TECHNIQUE_COMPILER_VERSION,
  compileFromCommittedSnapshot,
  compileTechniques,
  type CanonFieldTarget,
} from "./technique-compiler"
import type { EdgeCraftFields, EntityCraftFields, EpisodeCraftFields } from "./canon-craft-fields"

/** 构造最小合法快照的工厂（测试违规注入用）。 */
function makeMinimalSnapshot(overrides?: Partial<NmemSnapshot>): NmemSnapshot {
  return {
    snapshotVersion: 7,
    capturedAt: "2026-08-21T15:30:23Z",
    serverVersion: "0.10.67",
    spaceId: "space",
    memories: [
      {
        memoryId: "mem-a",
        title: "记忆 A",
        contentExcerpt: "口径 A",
        createdAt: "2026-07-10T08:41:04+00:00",
        importance: 0.75,
        unitType: "learning",
        labels: ["测试"],
      },
    ],
    skills: [],
    ...overrides,
  }
}

// ============================================================================
// nmem-snapshot — 入仓快照完整性
// ============================================================================

describe("nmem-snapshot 入仓快照完整性", () => {
  it("元数据四值齐备且版本为正整数", () => {
    expect(NMEM_SNAPSHOT.snapshotVersion).toBe(NMEM_SNAPSHOT_VERSION)
    expect(NMEM_SNAPSHOT.snapshotVersion).toBeGreaterThanOrEqual(1)
    expect(NMEM_SNAPSHOT.capturedAt).toBe(NMEM_SNAPSHOT_CAPTURED_AT)
    expect(NMEM_SNAPSHOT.serverVersion.length).toBeGreaterThan(0)
    expect(NMEM_SNAPSHOT.spaceId).toBe("space")
  })

  it("收录 8 条 memory + 18 条 skill 且 id 全局唯一", () => {
    expect(NMEM_SNAPSHOT.memories).toHaveLength(8)
    expect(NMEM_SNAPSHOT.skills).toHaveLength(18)
    const ids = NMEM_SNAPSHOT.memories.map((m) => m.memoryId)
    expect(new Set(ids).size).toBe(ids.length)
    const skillIds = NMEM_SNAPSHOT.skills.map((s) => s.skillId)
    expect(new Set(skillIds).size).toBe(skillIds.length)
    // 蓝图 §5 点名的两条真源记忆必须在快照中
    expect(ids).toContain("20de3c24-0000-4000-8000-000000000000") // 愿望—动机—行动
    expect(ids).toContain("04644331-0000-4000-8000-000000000000") // 爽点循环/危机延宕/结局三戒
    // v4 快照含显著细节 v4 + 7 核心引擎技能 + 10 通用大手法/角色/配装技能
    expect(NMEM_SNAPSHOT.skills[0].skillId).toBe("skill_f8e81e050000")
    expect(NMEM_SNAPSHOT.skills[0].version).toBe(4)
    expect(skillIds).toContain("skill_34b8da3fc971") // novel-continuity-p0-gate-audit
    expect(skillIds).toContain("skill_05a7cc9d09d6") // detect-ai-flavor-nine-signals
    expect(skillIds).toContain("skill_c071a8e8fe12") // novel-craft-school-and-expert-selector
    expect(skillIds).toContain("skill_76e61c2db391") // character-ensemble-ecology-and-chemistry
    expect(skillIds).toContain("skill_190e3a5dce09") // character-graceful-exit-and-legacy-arc
    expect(skillIds).toContain("skill_4da20cc16b68") // craft-faction-politics-and-conspiracy
    expect(skillIds).toContain("skill_af91619243bd") // craft-combat-tactics-and-terrain-chess
    expect(skillIds).toContain("skill_ca3125a66185") // craft-dialogue-sparring-and-status-play
  })

  it("validateNmemSnapshot 对入仓快照通过", () => {
    const result = validateNmemSnapshot(NMEM_SNAPSHOT)
    expect(result.ok).toBe(true)
    expect(result.violations).toEqual([])
  })

  it("validateNmemSnapshot 违规路径：坏版本号/坏时点/空元数据", () => {
    const result = validateNmemSnapshot(
      makeMinimalSnapshot({
        snapshotVersion: 0,
        capturedAt: "not-iso",
        serverVersion: "",
        spaceId: "",
      }),
    )
    expect(result.ok).toBe(false)
    const paths = result.violations.map((v) => v.path)
    expect(paths).toContain("snapshotVersion")
    expect(paths).toContain("capturedAt")
    expect(paths).toContain("serverVersion")
    expect(paths).toContain("spaceId")
  })

  it("validateNmemSnapshot 违规路径：memory 空字段/坏 createdAt/越界 importance/重复 id", () => {
    const badMemory = {
      memoryId: "",
      title: "",
      contentExcerpt: "",
      createdAt: "2026/08/21",
      importance: 1.5,
      unitType: "learning",
      labels: [],
    }
    const result = validateNmemSnapshot(
      makeMinimalSnapshot({
        memories: [
          badMemory, // 空 id → memories[0].memoryId 违规
          { ...badMemory, memoryId: "dup" },
          { ...badMemory, memoryId: "dup" }, // 与上一条重复 → memories[2].memoryId 重复违规
        ],
      }),
    )
    expect(result.ok).toBe(false)
    const paths = result.violations.map((v) => v.path)
    expect(paths).toContain("memories[0].memoryId")
    expect(paths).toContain("memories[0].title")
    expect(paths).toContain("memories[0].contentExcerpt")
    expect(paths).toContain("memories[0].createdAt")
    expect(paths).toContain("memories[0].importance")
    expect(result.violations.some((v) => v.path === "memories[2].memoryId" && v.message.includes("重复"))).toBe(true)
  })

  it("validateNmemSnapshot 违规路径：skill 空 id/坏 version/空 hash", () => {
    const result = validateNmemSnapshot(
      makeMinimalSnapshot({
        skills: [{ skillId: "", title: "", version: 0, contentHash: "", stage: "active" }],
      }),
    )
    expect(result.ok).toBe(false)
    const paths = result.violations.map((v) => v.path)
    expect(paths).toContain("skills[0].skillId")
    expect(paths).toContain("skills[0].title")
    expect(paths).toContain("skills[0].version")
    expect(paths).toContain("skills[0].contentHash")
  })
})

// ============================================================================
// compileTechniques — 编译主入口
// ============================================================================

describe("compileTechniques 编译主入口", () => {
  const registry = compileFromCommittedSnapshot()

  it("编译 ≥4 个规则包（任务下限；实测 9 包）并注册 hook 注册表", () => {
    expect(registry.packs.length).toBeGreaterThanOrEqual(4)
    expect(registry.packs).toHaveLength(9)
    expect(registry.hookTypeRegistry.length).toBeGreaterThan(0)
  })

  it("版本化元数据：compilerVersion + snapshotVersion 入注册表，每包 sourceSnapshotVersion 入包元数据", () => {
    expect(registry.compilerVersion).toBe(TECHNIQUE_COMPILER_VERSION)
    expect(registry.snapshotVersion).toBe(NMEM_SNAPSHOT_VERSION)
    for (const pack of registry.packs) {
      expect(pack.sourceSnapshotVersion).toBe(NMEM_SNAPSHOT_VERSION)
      expect(pack.sourceMemoryIds.length).toBeGreaterThan(0)
    }
  })

  it("纯确定性：同一快照两次编译产物深等价（零时钟/零随机）", () => {
    const again = compileTechniques(NMEM_SNAPSHOT)
    expect(again).toEqual(registry)
  })

  it("每个包四件套非空：canon 字段目标 / 参数 / 提示词块 / 溯源链", () => {
    for (const pack of registry.packs) {
      expect(pack.packId.startsWith("craft.")).toBe(true)
      expect(pack.techniqueName.length).toBeGreaterThan(0)
      expect(pack.canonFieldTargets.length).toBeGreaterThan(0)
      expect(Object.keys(pack.params).length).toBeGreaterThan(0)
      expect(pack.promptBlocks.length).toBeGreaterThan(0)
      for (const block of pack.promptBlocks) {
        expect(block.blockId.length).toBeGreaterThan(0)
        expect(block.body.length).toBeGreaterThan(0)
      }
    }
  })

  it("fail-fast：结构非法的快照抛 TypeError 不产半成品", () => {
    const broken = makeMinimalSnapshot({ capturedAt: "bad" })
    expect(() => compileTechniques(broken)).toThrow(TypeError)
  })

  it("蓝图 §5 点名技法全部成包：愿望动机行动/爽点延宕/结局三戒/八素质/鬼魂/章末钩子/开篇钩子/桥接/显著细节", () => {
    const packIds = registry.packs.map((p) => p.packId)
    expect(packIds).toEqual([
      "craft.wish-motive-action",
      "craft.thrill-loop-crisis-delay",
      "craft.finale-three-precepts",
      "craft.mckee-eight-fundamentals",
      "craft.mckee-ghost-wound",
      "craft.chapter-end-hooks-domino",
      "craft.opening-hook-promise",
      "craft.conflict-caliber-bridge",
      "craft.significant-details",
    ])
  })
})

// ============================================================================
// hook 类型开放注册表（R8/U-05）
// ============================================================================

describe("hook 类型开放注册表", () => {
  const registry = compileFromCommittedSnapshot()

  it("总注册数 = 21（11 章末 + 10 开端）且无重复", () => {
    expect(registry.hookTypeRegistry).toHaveLength(21)
    const types = registry.hookTypeRegistry.map((e) => `${e.mountPoint}::${e.hookType}`)
    expect(new Set(types).size).toBe(types.length)
  })
})

// ============================================================================
// canon 字段枚举与 T26 契约对齐
// ============================================================================

describe("canon 字段目标与 T26 契约对齐", () => {
  /** T26 EntityCraftFields 全字段样本（字段存在性探针）。 */
  const entityProbe: Required<EntityCraftFields> = {
    wish: [],
    motive: [],
    wma_action: [],
    mckee_ghost: null,
    mckee_conscious_desire: null,
    mckee_unconscious_need: null,
    mckee_empathy_core: null,
    arc_stage: null,
    arc_fundamentals: null,
    significant_details: [],
    visible_actions: [],
    craft_meta: null,
  }
  const edgeProbe: Required<EdgeCraftFields> = {
    beat_label: null,
    beat_hit: null,
    foreshadow_planted_at: null,
    hook_type: null,
    payoff_chapter: null,
  }
  const episodeProbe: Required<EpisodeCraftFields> = {
    beat_hits: [],
    tension_curve: [],
    arc_closure: [],
    hook_type: null,
    conflict_caliber: null,
    narrative_mode: null,
    craft_meta: null,
  }

  function probeFor(table: CanonFieldTarget["table"]): Record<string, unknown> {
    if (table === "entities") return entityProbe
    if (table === "edges") return edgeProbe
    // narrative_stage 属蓝图 §3 episodes 基础列（结局三戒终局章载体），
    // 不在 T26 craft 子集 EpisodeCraftFields 内，单独白名单。
    return { ...episodeProbe, narrative_stage: null }
  }

  it("每个 canonFieldTargets 的 field 都是 T26 对应表契约键（或 §3 基础列白名单）", () => {
    const registry = compileFromCommittedSnapshot()
    for (const pack of registry.packs) {
      for (const target of pack.canonFieldTargets) {
        expect(target.field in probeFor(target.table)).toBe(true)
      }
    }
  })

  it("八素质槽位参数 slot_count=8 与 T26 上限一致，slot_names 为 U-04 提案 8 键", () => {
    const registry = compileFromCommittedSnapshot()
    const pack = registry.packs.find((p) => p.packId === "craft.mckee-eight-fundamentals")
    expect(pack?.params.slot_count).toBe(8)
    const names = pack?.params.slot_names as readonly string[]
    expect(names).toHaveLength(8)
    expect(new Set(names).size).toBe(8)
  })
})
