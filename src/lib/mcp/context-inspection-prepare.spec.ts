// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { ChapterPlanView, ContextPack } from "@/lib/novel/context"
import { DEFAULT_NOVEL_CONFIG, DEFAULT_RERANK_CONFIG } from "@/stores/wiki-store"
import {
  createPrepareWriteCache,
  normalizePrepareWriteContextParams,
  runPrepareWriteContext,
  type PrepareWriteContextDeps,
} from "./context-inspection-prepare"
import type { ContextRuntimeConfig } from "./context-inspection-projection"

function makeRuntimeConfig(): ContextRuntimeConfig {
  return {
    novelMode: true,
    novelConfig: {
      ...DEFAULT_NOVEL_CONFIG,
      contextTokenBudget: 16_000,
      hardInjectEnabled: true,
    },
    llmConfig: {
      provider: "openai",
      apiKey: "",
      model: "test",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 128_000,
      httpConnectTimeoutMs: 10_000,
    },
    embeddingConfig: { enabled: false, endpoint: "", apiKey: "", model: "" },
    rerankConfig: { ...DEFAULT_RERANK_CONFIG, enabled: false },
    revisionFeedbackWindowConfig: {
      currentChapterIncludeShouldImprove: true,
      previousChapterCarryEnabled: true,
      lookbackChapterCount: 3,
      lookbackIncludeMustFixOnly: true,
    },
  }
}

function makePack(): ContextPack {
  return {
    task: "准备写作第76章",
    chapterGoal: "第76章目标：林渊突围寒潭。",
    outline: "第76章大纲：正面迎击。",
    recentSummaries: ["第75章摘要：林渊退入寒潭。"],
    previousChapterEnding: "冰面裂开，白玉律尺发出低鸣。",
    characterStates: "- 林渊：重伤\n- 路人甲（已退场）：南境商贩",
    soulDoc: "冷峻写实修仙。",
    characterAuras: "林渊：惜字如金。",
    cognitionStates: "林渊未知援军已至。",
    foreshadowingStates: "- [推进中] 白玉律尺暗裂",
    timeline: "深冬第三夜。",
    relatedSettings: "背景设定长文。".repeat(60),
    canonRules: "永久道行池严禁扣血。",
    writingStyle: "节奏凌厉。".repeat(30),
    searchResults: "旧章节检索结果。".repeat(80),
    graphSearchResults: "图谱扩展结果。".repeat(80),
    mustDo: "必须兑现律尺反噬。",
    mustAvoid: "禁止死人复生。",
    nextChapterAdvice: "衔接第三卷。",
    revisionDirectives: "",
    worldBlueprint: "宏观世界观百科长文。".repeat(80),
    activeEntities: [{ entityId: "c1", name: "林渊", type: "character" }],
  }
}

function makeDeps(pack = makePack()): PrepareWriteContextDeps {
  return {
    readProjectPath: () => "/book",
    readRuntimeConfig: () => makeRuntimeConfig(),
    listChapters: async () => [{ name: "第75章.md", path: "/book/QM/chapters/第75章.md" }],
    listDrafts: async () => [],
    buildContextPack: async (_pp, task) => ({ ...pack, task }),
    buildChapterPlan: async (_pp, chapterNumber) =>
      ({ chapterNumber, generatedAt: "2026-12-29T00:00:00Z" }) as unknown as ChapterPlanView,
    loadGoldMaterials: async () => ({ anchors: [], exemplars: [], merged: [] }),
    prepareCache: createPrepareWriteCache(),
  }
}

describe("Issue #156.2: context-inspection-prepare budget pruner wiring", () => {
  it("attaches budgetPruneReport and honors budgetTokens / pinnedKeys / mutedKeys without breaking default calls", async () => {
    const defaultRes = await runPrepareWriteContext("/book", { includePlanningView: false }, makeDeps())
    expect(defaultRes.budgetPruneReport).toBeDefined()
    expect(defaultRes.budgetPruneReport?.configSource).toBe("default")
    expect(defaultRes.budgetPruneReport?.l0Tokens).toBeGreaterThan(0)
    expect(defaultRes.prompt.text).toContain("宏观世界观百科长文")

    const mutedRes = await runPrepareWriteContext(
      "/book",
      {
        includePlanningView: false,
        includePack: true,
        budgetTokens: 400,
        pinnedKeys: ["worldBlueprint"],
        mutedKeys: ["searchResults"],
      },
      makeDeps(),
    )
    expect(mutedRes.budgetPruneReport?.configSource).toBe("request")
    expect(mutedRes.budgetPruneReport?.mutedKeys).toEqual(["searchResults"])
    expect(mutedRes.budgetPruneReport?.pinnedKeys).toEqual(["worldBlueprint"])
    expect(
      mutedRes.budgetPruneReport?.excludedSlices.some(
        (s) => s.key === "searchResults" && s.exclusionReason === "muted",
      ),
    ).toBe(true)
    expect(
      mutedRes.budgetPruneReport?.includedSlices.some(
        (s) => s.key === "worldBlueprint" && s.effectiveTier === "L0" && s.pinned,
      ),
    ).toBe(true)
    expect(mutedRes.contextPack?.searchResults).toBe("")
    expect(mutedRes.prompt.text).not.toContain("旧章节检索结果")
    expect(mutedRes.prompt.text).toContain("宏观世界观百科长文")
  })

  it("validates budget override params and rejects prepareId cache drift on budget overrides", async () => {
    expect(() => normalizePrepareWriteContextParams({ budgetTokens: 10 })).toThrow(/budgetTokens/)
    expect(() => normalizePrepareWriteContextParams({ pinnedKeys: [123] })).toThrow(/pinnedKeys/)

    const deps = makeDeps()
    const first = await runPrepareWriteContext(
      "/book",
      { includePlanningView: false, budgetTokens: 2000, mutedKeys: ["searchResults"] },
      deps,
    )
    await expect(
      runPrepareWriteContext(
        "/book",
        { prepareId: first.prepareId, includePlanningView: false, budgetTokens: 3000 },
        deps,
      ),
    ).rejects.toThrow(/预算裁剪参数/)
  })

  it("applies default budget pruning without overrides, falls back from 0 to 16000, and computes packMetadata on effectivePack (Issue #191.1)", async () => {
    const zeroDefaultDeps: PrepareWriteContextDeps = {
      ...makeDeps(),
      readRuntimeConfig: () => ({
        ...makeRuntimeConfig(),
        novelConfig: { ...DEFAULT_NOVEL_CONFIG, contextTokenBudget: 0, hardInjectEnabled: true },
      }),
    }
    const zeroRes = await runPrepareWriteContext("/book", { includePlanningView: false }, zeroDefaultDeps)
    expect(zeroRes.budgetPruneReport?.totalBudgetTokens).toBe(16_000)
    expect(zeroRes.budgetPruneReport?.excludedSlices).toEqual([])
    expect(zeroRes.prompt.text).toContain("宏观世界观百科长文")

    // 无请求/文件覆写，仅通过项目默认 contextTokenBudget 触发裁剪时也应生效，且 packMetadata 对齐裁剪后的 effectivePack
    const tightDefaultDeps: PrepareWriteContextDeps = {
      ...makeDeps(),
      readRuntimeConfig: () => ({
        ...makeRuntimeConfig(),
        novelConfig: { ...DEFAULT_NOVEL_CONFIG, contextTokenBudget: 400, hardInjectEnabled: true },
      }),
    }
    const tightRes = await runPrepareWriteContext(
      "/book",
      { includePlanningView: false, includePack: true },
      tightDefaultDeps,
    )
    expect(tightRes.budgetPruneReport?.configSource).toBe("default")
    expect(tightRes.budgetPruneReport?.excludedSlices.length).toBeGreaterThan(0)
    expect(tightRes.contextPack?.worldBlueprint).toBe("")
    expect(tightRes.prompt.text).not.toContain("宏观世界观百科长文")
    expect(tightRes.packMetadata.packChars).toBe(JSON.stringify(tightRes.contextPack).length)
    expect(tightRes.packMetadata.packChars).toBeLessThan(zeroRes.packMetadata.packChars)
  })
})
