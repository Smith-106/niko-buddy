// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import * as planningWriteParsers from "@/lib/mcp/planning-write-parsers"
import type {
  CompassUpdateResult,
  DirectorCommitPhaseResult,
  DirectorUpsertWorldResult,
  ForeshadowingUpsertResult,
  RulesUpsertBookRulesResult,
  SubplotUpsertResult,
} from "@/lib/mcp/planning-write-tools"
import { createMainControlMcpWriteTools } from "./main-control-mcp-tools"
import {
  buildMainControlMcpWriteTools,
  type MainControlMcpWriteLoaders,
} from "./main-control-mcp-write-tools"

const PROJECT = "/proj/demo"

function requireTool(map: ReadonlyMap<string, { name: string; execute: (p: Record<string, unknown>) => Promise<string>; generatePreview?: (p: Record<string, unknown>) => Promise<string> }>, name: string) {
  const tool = map.get(name)
  if (!tool) throw new Error(`missing tool: ${name}`)
  return tool
}

async function previewOf(
  map: ReadonlyMap<string, { name: string; generatePreview?: (p: Record<string, unknown>) => Promise<string> }>,
  name: string,
  params: Record<string, unknown>,
): Promise<string> {
  const tool = map.get(name)
  if (!tool?.generatePreview) throw new Error(`missing preview: ${name}`)
  return tool.generatePreview(params)
}

function makeLoaders(overrides: Partial<MainControlMcpWriteLoaders> = {}): MainControlMcpWriteLoaders {
  return {
    loadPlanningWriteParsers: async () => planningWriteParsers,
    loadPlanningWriteTools: async () => ({
      runDirectorUpsertWorld: vi.fn(async () => ({ ok: "world" })) as unknown as typeof import("@/lib/mcp/planning-write-tools").runDirectorUpsertWorld,
      runDirectorCommitPhase: vi.fn(async () => ({ ok: "commit" })) as unknown as typeof import("@/lib/mcp/planning-write-tools").runDirectorCommitPhase,
      runRulesUpsertBookRules: vi.fn(async () => ({ ok: "rules" })) as unknown as typeof import("@/lib/mcp/planning-write-tools").runRulesUpsertBookRules,
      runCompassUpdate: vi.fn(async () => ({ ok: "compass" })) as unknown as typeof import("@/lib/mcp/planning-write-tools").runCompassUpdate,
      runForeshadowingUpsert: vi.fn(async () => ({ ok: "fs" })) as unknown as typeof import("@/lib/mcp/planning-write-tools").runForeshadowingUpsert,
      runSubplotUpsert: vi.fn(async () => ({ ok: "sp" })) as unknown as typeof import("@/lib/mcp/planning-write-tools").runSubplotUpsert,
    }) as unknown as typeof import("@/lib/mcp/planning-write-tools"),
    loadDirectorAutoAdvance: async () => ({
      upsertCharacterEntity: vi.fn(async (pp: string, entry: { name: string }) => `${pp}/wiki/entities/characters/${entry.name}.md`),
    }) as unknown as typeof import("../planning/director-auto-advance"),
    ...overrides,
  }
}

describe("main-control-mcp-write-tools — full preview branches, default loaders & error catches", () => {
  it("renders rich preview lines for every planning/character write tool", async () => {
    const tools = buildMainControlMcpWriteTools(PROJECT, undefined, makeLoaders())
    const byName = new Map(tools.map((t) => [t.name, t]))

    const worldPreview = await previewOf(byName, "director_upsert_world", {
      worldType: "科幻",
      mode: "merge",
      layers: { axioms: ["光速上限"], background: ["星际纪元"] },
      crossRefs: [{ from: "axioms", to: "background", term: "光速" }],
      deriveFromEntities: true,
      fillMissingRequired: true,
    })
    expect(worldPreview).toContain("世界类型：科幻")
    expect(worldPreview).toContain("更新层（2）：axioms、background")
    expect(worldPreview).toContain("跨层引用：1 条")
    expect(worldPreview).toContain("启用实体衍生")
    expect(worldPreview).toContain("自动补全必填层")

    const charPreview = await previewOf(byName, "character_upsert", {
      name: "林澈",
      role: "protagonist",
      desire: "破案",
      flaw: "执念过深",
    })
    expect(charPreview).toContain("林澈")
    expect(charPreview).toContain("protagonist")

    const fsPreview = await previewOf(byName, "foreshadowing_upsert", {
      id: "fs_1",
      name: "青铜镜",
      status: "resolved",
      plantedChapter: 1,
      resolvedChapter: 15,
    })
    expect(fsPreview).toContain("伏笔 ID：fs_1")
    expect(fsPreview).toContain("伏笔名称：青铜镜")
    expect(fsPreview).toContain("回收章号：第 15 章")

    const rulesPreview = await previewOf(byName, "rules_upsert_book_rules", {
      mode: "merge",
      prohibitions: ["禁降智"],
      allowedDeviations: ["番外"],
      protagonist: { name: "林澈", personalityLock: ["冷静"] },
      genreLock: { primary: "悬疑", forbidden: ["后宫"] },
      eraConstraints: { enabled: true, period: "现代" },
      fanficMode: "au",
    })
    expect(rulesPreview).toContain("豁免项：1 条")
    expect(rulesPreview).toContain("主角约束：林澈")
    expect(rulesPreview).toContain("题材锁定：悬疑")
    expect(rulesPreview).toContain("包含时代/地域约束配置")
    expect(rulesPreview).toContain("同人模式：au")

    const commitPreview = await previewOf(byName, "director_commit_phase", {
      expectedPhase: "idea",
      idea: { title: "新书名", genre: "刑侦" },
      retryIfFailed: false,
      persistOnBlocked: true,
    })
    expect(commitPreview).toContain("期望当前阶段：idea")
    expect(commitPreview).toContain("更新创意字段：title、genre")
    expect(commitPreview).toContain("失败自动重试：否")
    expect(commitPreview).toContain("阻断时持久化：是")

    const compassPreview1 = await previewOf(byName, "compass_update", {
      endingDirection: "明暗同归",
      newThreads: ["暗线1"],
      resolvedThreads: ["旧线2"],
      estimatedScale: "4卷",
      declareFinalVolume: 4,
    })
    expect(compassPreview1).toContain("终局方向：明暗同归")
    expect(compassPreview1).toContain("新增长线（1）：暗线1")
    expect(compassPreview1).toContain("收束长线（1）：旧线2")
    expect(compassPreview1).toContain("规模区间：4卷")
    expect(compassPreview1).toContain("宣告收官卷：第 4 卷")

    const compassPreviewEmpty = await previewOf(byName, "compass_update", {
      endingDirection: "",
      estimatedScale: "",
    })
    expect(compassPreviewEmpty).toContain("(清空)")

    const subplotPreviewTrue = await previewOf(byName, "subplot_upsert", {
      id: "sp_1",
      title: "码头走私",
      status: "active",
      startChapter: 2,
      lastSeenChapter: 5,
      targetResolutionChapter: 12,
      resolvedChapter: 12,
      abandoned: true,
      progressEntry: "取得账本",
    })
    expect(subplotPreviewTrue).toContain("最近出场：第 5 章")
    expect(subplotPreviewTrue).toContain("目标收束：第 12 章")
    expect(subplotPreviewTrue).toContain("实际收束：第 12 章")
    expect(subplotPreviewTrue).toContain("标记废弃：是")

    const subplotPreviewFalse = await previewOf(byName, "subplot_upsert", {
      id: "sp_1",
      abandoned: false,
    })
    expect(subplotPreviewFalse).toContain("标记废弃：否")
  })

  it("executes both via injected deps and default loader runners, and catches execution errors", async () => {
    // 1. Default loader fallback path when deps are omitted
    const defaultLoaderTools = buildMainControlMcpWriteTools(PROJECT, undefined, makeLoaders())
    const byDefaultName = new Map(defaultLoaderTools.map((t) => [t.name, t]))

    expect(await requireTool(byDefaultName, "director_upsert_world").execute({ worldType: "科幻" })).toContain("world")
    expect(
      await requireTool(byDefaultName, "character_upsert").execute({
        name: "林澈",
        role: "protagonist",
        desire: "真相",
        flaw: "多疑",
      }),
    ).toContain("林澈")
    expect(await requireTool(byDefaultName, "foreshadowing_upsert").execute({ name: "古玉" })).toContain("fs")
    expect(await requireTool(byDefaultName, "rules_upsert_book_rules").execute({ prohibitions: ["禁降智"] })).toContain("rules")
    expect(await requireTool(byDefaultName, "director_commit_phase").execute({ expectedPhase: "idea" })).toContain("commit")
    expect(await requireTool(byDefaultName, "compass_update").execute({ endingDirection: "光明" })).toContain("compass")
    expect(await requireTool(byDefaultName, "subplot_upsert").execute({ title: "支线A" })).toContain("sp")

    // 2. Error catch path when character_upsert or planning write fails
    expect(await requireTool(byDefaultName, "character_upsert").execute({ name: "" })).toContain("执行失败")
    expect(await requireTool(byDefaultName, "director_upsert_world").execute({ unknownParam: 1 })).toContain("执行失败")

    // 3. Injected deps path via createMainControlMcpWriteTools
    const injectedTools = createMainControlMcpWriteTools(PROJECT, {
      runDirectorUpsertWorld: async () => ({ world: "injected" }) as unknown as DirectorUpsertWorldResult,
      upsertCharacterEntity: async () => `${PROJECT}/wiki/entities/characters/custom.md`,
      runForeshadowingUpsert: async () => ({ fs: "injected" }) as unknown as ForeshadowingUpsertResult,
      runRulesUpsertBookRules: async () => ({ rules: "injected" }) as unknown as RulesUpsertBookRulesResult,
      runDirectorCommitPhase: async () => ({ commit: "injected" }) as unknown as DirectorCommitPhaseResult,
      runCompassUpdate: async () => ({ compass: "injected" }) as unknown as CompassUpdateResult,
      runSubplotUpsert: async () => ({ sp: "injected" }) as unknown as SubplotUpsertResult,
    })
    expect(injectedTools).toHaveLength(7)
    const injectedChar = injectedTools.find((t) => t.name === "character_upsert")
    if (!injectedChar) throw new Error("missing injected character_upsert")
    expect(await injectedChar.execute({
      name: "苏晴",
      role: "supporting",
      desire: "自保",
      flaw: "怯懦",
    })).toContain("custom.md")
  })
})
