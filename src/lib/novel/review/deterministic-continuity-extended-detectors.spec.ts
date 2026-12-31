// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest"
import { runExtendedContinuityDetectors } from "./deterministic-continuity-extended-detectors"
import type {
  ContinuityEngineConfig,
  ReadonlyStore,
} from "./deterministic-continuity-engine"

const TEST_CONFIG = {
  deadCharacterPatterns: ["已死亡", "死亡", "亡故"],
} as ContinuityEngineConfig

function makeStore(overrides: Partial<ReadonlyStore> = {}): ReadonlyStore {
  return {
    currentChapter: 10,
    characters: [],
    subplots: [],
    snapshots: [],
    foreshadowing: [],
    ...overrides,
  }
}

describe("deterministic-continuity-extended-detectors (full 8-detector branch coverage)", () => {
  it("covers plot_continuity, causal_chain, and location_consistency branches", () => {
    const store = makeStore({
      currentChapter: 10,
      subplots: [
        { id: "sp-bad", title: "旧账", status: "resolved", startChapter: 5, resolvedChapter: 3 } as never,
        { id: "sp-ok", title: "新账", status: "resolved", startChapter: 2, resolvedChapter: 4 } as never,
      ],
      snapshots: [
        { chapterNumber: 1, events: ["主角陷入绝境"] } as never,
        { chapterNumber: 5, events: ["平淡逛街"] } as never,
        { chapterNumber: 6, events: ["主角被俘"] } as never,
        { chapterNumber: 10, events: ["成功获救"] } as never,
        { chapterNumber: 11 } as never,
      ],
      characters: [
        { characterName: "亡者甲", status: "已死亡", currentLocation: "北境", lastUpdatedChapter: 4 } as never,
        { characterName: "行者乙", status: undefined, currentLocation: "京城", lastUpdatedChapter: 8 } as never,
        { characterName: "无位丙", status: "存活", currentLocation: "   ", lastUpdatedChapter: 8 } as never,
      ],
      presenceEvents: [
        { ref: "character:亡者甲", chapter: 7, location: "南疆" } as never,
        { ref: "character:亡者甲", chapter: 3, location: "北境" } as never,
        { ref: "character:行者乙", chapter: 8, location: "江南" } as never,
        { ref: "character:行者乙", chapter: 8, location: "京城" } as never,
        { ref: "character:行者乙", chapter: 8, location: "   " } as never,
        { ref: "character:行者乙", chapter: 9, location: "西域" } as never,
      ],
      timelineEvents: [
        { ref: "ev-future", chapter: 5, referencedChapter: 9 } as never,
        { ref: "ev-past", chapter: 5, referencedChapter: 3 } as never,
      ],
    })

    const findings = runExtendedContinuityDetectors(store, TEST_CONFIG)
    expect(findings.some((f) => f.taxonomyDimId === "plot_continuity" && f.ref === "subplot:sp-bad")).toBe(true)
    expect(findings.some((f) => f.taxonomyDimId === "plot_continuity" && f.ref === "chapter:5")).toBe(true)
    expect(findings.some((f) => f.taxonomyDimId === "plot_continuity" && f.ref === "chapter:10")).toBe(false)
    expect(findings.some((f) => f.taxonomyDimId === "causal_chain" && f.type === "dead_character_state")).toBe(true)
    expect(findings.some((f) => f.taxonomyDimId === "causal_chain" && f.ref === "ev-future")).toBe(true)
    expect(findings.some((f) => f.taxonomyDimId === "location_consistency" && f.ref === "character:行者乙")).toBe(true)

    // Empty presenceEvents & empty characters early returns
    expect(runExtendedContinuityDetectors(makeStore(), TEST_CONFIG)).toEqual([])
  })

  it("covers ability_consistency, canon_alignment, memory_consistency, secret_guarding, and emotional_arc_consistency branches", () => {
    const store = makeStore({
      currentChapter: 12,
      chapterText:
        "林渊冷笑一声，抬手催动青莲剑诀破空而出。林渊竟显得双手健全，丝毫不见伤势。林渊当众说破皇室血脉之谜。沈清顺手脱口而出幕后黑手就是太师。",
      characters: [
        {
          characterName: "林渊",
          status: "断臂重伤",
          lastUpdatedChapter: 6,
          abilities: ["已废（青莲剑诀）", "已废", "完好刀法", "封印（寒冰掌）"],
          relationships: {
            "秘密:皇室血脉": "绝密",
            "秘密:短": "太短跳过",
            "备注": "普通关系",
            "非串": 123 as unknown as string,
          },
        } as never,
        {
          characterName: "沈清",
          status: "存活",
          lastUpdatedChapter: 8,
          abilities: undefined,
          relationships: {
            "知情": "保密:幕后黑手",
            "其他": "保密:未泄露项",
          },
        } as never,
        {
          characterName: "",
          status: "断臂",
          lastUpdatedChapter: 2,
          relationships: { "秘密:空名": "跳过" },
        } as never,
        {
          characterName: "未出场者",
          status: "断臂",
          lastUpdatedChapter: 2,
          abilities: ["已废（雷法）"],
        } as never,
      ],
      snapshots: [
        { chapterNumber: 1, summary: "众人平静", events: [], characterStateChanges: [] } as never,
        { chapterNumber: 2, summary: "林渊彻底忘却当年旧事", events: undefined, characterStateChanges: undefined } as never,
        { chapterNumber: 3, summary: "日常赶路", events: ["夜宿客栈"], characterStateChanges: ["林渊暴怒决裂"] } as never,
        { chapterNumber: 4, summary: "林渊欣喜若狂", events: ["无桥段"], characterStateChanges: ["林渊清晰记得旧事"] } as never,
        { chapterNumber: 5, summary: "林渊悲痛欲绝", events: ["突变"], characterStateChanges: [] } as never,
        { chapterNumber: 6, summary: "林渊释然大笑", events: ["两人和解"], characterStateChanges: [] } as never,
        { chapterNumber: 10, summary: "跳跃超过2章", events: [], characterStateChanges: ["林渊狂喜"] } as never,
      ],
    })

    const findings = runExtendedContinuityDetectors(store, TEST_CONFIG)
    expect(findings.some((f) => f.taxonomyDimId === "ability_consistency")).toBe(true)
    expect(findings.some((f) => f.taxonomyDimId === "canon_alignment")).toBe(true)
    expect(findings.some((f) => f.taxonomyDimId === "memory_consistency")).toBe(true)
    expect(findings.filter((f) => f.taxonomyDimId === "secret_guarding")).toHaveLength(2)
    expect(findings.filter((f) => f.taxonomyDimId === "emotional_arc_consistency").length).toBeGreaterThanOrEqual(2)

    // No erased chapter -> memory_consistency returns []
    const noErase = runExtendedContinuityDetectors(
      makeStore({
        chapterText: "   ",
        snapshots: [
          { chapterNumber: 1 } as never,
          { chapterNumber: 2, summary: "林渊悲痛欲绝" } as never,
          { chapterNumber: 3, summary: "林渊释然大笑，双方澄清误会" } as never,
        ],
      }),
      TEST_CONFIG,
    )
    expect(noErase).toEqual([])
  })

  it("Issue #67: respects isAlive/deathChapter and disambiguates transitive/idiom phrases containing 死", () => {
    const singleCharConfig = {
      deadCharacterPatterns: ["死", "亡", "殒", "逝", "毙"],
    } as ContinuityEngineConfig

    const store = makeStore({
      currentChapter: 49,
      characters: [
        // 真实复现场景 1：显式 isAlive: true 且 status 含「逼死」「死守」
        {
          characterName: "晏无瑕",
          isAlive: true,
          status: "逼死温伯衡后死守禁档暗阁",
          lastUpdatedChapter: 48,
        } as never,
        // 真实复现场景 2：显式 isAlive: true 且 status 含「钉死」
        {
          characterName: "陆清筹",
          isAlive: true,
          status: "留驻公署钉死晏无瑕十日",
          lastUpdatedChapter: 48,
        } as never,
        // 缺省 isAlive 但 status 为主动/固定复合词，不得误判死亡
        {
          characterName: "沈三",
          status: "死咬线索不放，逼死对手并守住死角",
          lastUpdatedChapter: 48,
        } as never,
        // 显式 isAlive: false + deathChapter，即使 status 不含「死」也必须判死并用 deathChapter
        {
          characterName: "温伯衡",
          isAlive: false,
          deathChapter: 47,
          status: "退场",
          lastUpdatedChapter: 48,
        } as never,
        // 缺省 isAlive 但为被动语态「被逼死」，仍应正确判死
        {
          characterName: "赵四",
          status: "于牢中被逼死",
          lastUpdatedChapter: 46,
        } as never,
      ],
      presenceEvents: [
        { ref: "character:晏无瑕", chapter: 49, location: "禁档暗阁" } as never,
        { ref: "character:陆清筹", chapter: 49, location: "公署" } as never,
        { ref: "character:沈三", chapter: 49, location: "长街" } as never,
        { ref: "character:温伯衡", chapter: 49, location: "义庄" } as never,
        { ref: "character:赵四", chapter: 49, location: "公堂" } as never,
      ],
    })

    const findings = runExtendedContinuityDetectors(store, singleCharConfig)
    const deadFindings = findings.filter((f) => f.taxonomyDimId === "causal_chain" && f.type === "dead_character_state")
    expect(deadFindings.map((f) => f.ref).sort()).toEqual(["character:温伯衡", "character:赵四"])
    const wenFinding = deadFindings.find((f) => f.ref === "character:温伯衡")
    expect(wenFinding?.evidence).toContain("deadAtCh=47")
  })

  it("#163.1: 转义正则元字符避免砖化 P0 门控，且按主体与活跃窗口收窄 memory/emotional 误报", () => {
    const store = makeStore({
      currentChapter: 60,
      chapterText:
        "李明(替身)冷笑一声，抬手施展A+级异能*。李明(替身)看起来完好无损。李明(替身)脱口而出秘密(甲+乙)[1]。",
      characters: [
        {
          characterName: "李明(替身)",
          status: "断臂重伤",
          lastUpdatedChapter: 58,
          abilities: ["已废：A+级异能*"],
          relationships: {
            "秘密:秘密(甲+乙)[1]": "绝密",
          },
        } as never,
        {
          characterName: "林渊",
          status: "存活",
          lastUpdatedChapter: 58,
        } as never,
        {
          characterName: "王强",
          status: "存活",
          lastUpdatedChapter: 58,
        } as never,
      ],
      snapshots: [
        { chapterNumber: 2, summary: "林渊焚毁旧信", events: [], characterStateChanges: ["林渊：暴怒决裂"] } as never,
        { chapterNumber: 3, summary: "王强欣喜若狂", events: [], characterStateChanges: ["王强：欣喜若狂"] } as never,
        { chapterNumber: 58, summary: "林渊平静赶路", events: [], characterStateChanges: ["林渊：暴怒决裂"] } as never,
        { chapterNumber: 59, summary: "王强欣喜若狂，王强回忆起童年", events: [], characterStateChanges: ["王强：欣喜若狂"] } as never,
      ],
    })

    // 元字符绝不抛 SyntaxError，且精准命中 ability/canon/secret
    const findings = runExtendedContinuityDetectors(store, TEST_CONFIG)
    expect(findings.some((f) => f.taxonomyDimId === "ability_consistency")).toBe(true)
    expect(findings.some((f) => f.taxonomyDimId === "canon_alignment")).toBe(true)
    expect(findings.some((f) => f.taxonomyDimId === "secret_guarding")).toBe(true)
    // 不同主体（林渊 vs 王强）与过期历史章（ch2/ch3）不触发 memory/emotional 误报
    expect(findings.filter((f) => f.taxonomyDimId === "memory_consistency")).toEqual([])
    expect(findings.filter((f) => f.taxonomyDimId === "emotional_arc_consistency")).toEqual([])
  })

  it("#216-1: resolveCharacterDeathChapter 复用权威 isDefinitiveDeathStatus，不误杀誓死/濒死/起死回生角色", () => {
    const singleCharConfig = {
      deadCharacterPatterns: ["死", "亡", "殒", "逝", "毙"],
    } as ContinuityEngineConfig

    const store = makeStore({
      currentChapter: 88,
      characters: [
        { characterName: "周卫国", status: "誓死追随主角北上", lastUpdatedChapter: 80 } as never,
        { characterName: "苏清璃", status: "濒死重伤后获救", lastUpdatedChapter: 80 } as never,
        { characterName: "沈炼", status: "服下丹药起死回生", lastUpdatedChapter: 80 } as never,
        { characterName: "陈平", status: "视死如归，与敌不死不休", lastUpdatedChapter: 80 } as never,
        { characterName: "反派首领", status: "于关口战死身亡", lastUpdatedChapter: 80 } as never,
      ],
      presenceEvents: [
        { ref: "character:周卫国", chapter: 88, location: "关城" } as never,
        { ref: "character:苏清璃", chapter: 88, location: "药庐" } as never,
        { ref: "character:沈炼", chapter: 88, location: "营帐" } as never,
        { ref: "character:陈平", chapter: 88, location: "关城" } as never,
        { ref: "character:反派首领", chapter: 88, location: "关城" } as never,
      ],
    })

    const findings = runExtendedContinuityDetectors(store, singleCharConfig)
    const deadFindings = findings.filter((f) => f.taxonomyDimId === "causal_chain" && f.type === "dead_character_state")
    expect(deadFindings.map((f) => f.ref)).toEqual(["character:反派首领"])
  })
})
