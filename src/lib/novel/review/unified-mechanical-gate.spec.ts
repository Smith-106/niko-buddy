// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { NovelReviewResult } from "./review-adapter"
import {
  dedupeMechanicalIssues,
  runUnifiedMechanicalGate,
  type UnifiedMechanicalGateDeps,
} from "./unified-mechanical-gate"

function makeMissingReadFile(files: Record<string, string> = {}) {
  return vi.fn(async (path: string) => {
    for (const [suffix, content] of Object.entries(files)) {
      if (path.endsWith(suffix)) return content
    }
    const err: NodeJS.ErrnoException = new Error(`ENOENT: ${path}`)
    err.code = "ENOENT"
    throw err
  })
}

function makeBaseDeps(overrides: Partial<UnifiedMechanicalGateDeps> = {}): UnifiedMechanicalGateDeps {
  return {
    readFileText: makeMissingReadFile(),
    listChapters: vi.fn(async () => []),
    runContinuityPreflight: vi.fn(async () => []),
    loadCharacterNames: vi.fn(async () => []),
    ...overrides,
  }
}

describe("unified-mechanical-gate (#171.1a)", () => {
  it("干净正文且 7 守卫全部启用时返回 mechanical_pass_pending_semantic（永不冒充 pass），P2 恒为 pending", async () => {
    const res = await runUnifiedMechanicalGate(
      {
        projectPath: "/proj",
        text: "檐下雨滴落进石阶缝隙，林远把青铜钥匙收进袖袋，转身推开木门。",
        chapterNumber: 3,
      },
      makeBaseDeps(),
    )

    expect(res.enabledGuards).toEqual({
      continuity: true,
      bookRules: true,
      worldBlueprint: true,
      declarativeInvariants: true,
      secrecyLocks: true,
      spatiotemporal: true,
      zeroFrameSeam: true,
      complianceOriginality: true,
    })
    expect(res.verdict).toBe("mechanical_pass_pending_semantic")
    expect(res.verdict).not.toBe("pass")
    expect(res.blockingGate).toBeNull()
    expect(res.qualityGate).toMatchObject({ priority: "P2", status: "pending", verdict: "pending" })
    expect(res.summary.p2Status).toBe("pending")
  })

  it("严格遵守 Consistency(P0) > Anti-AI(P1) > Quality(P2)：P0 与 P1 同时 error 时 blockingGate 恒为 consistency 且不可翻转", async () => {
    const p0Error: NovelReviewResult = {
      severity: "error",
      type: "consistency_mechanical",
      message: "已故角色重新出场",
      evidence: "character:林七",
      relatedMemory: "",
      suggestion: "删除已故角色动作",
    }
    const p1Error: NovelReviewResult = {
      severity: "error",
      type: "anti_ai",
      message: "机械 slop 阻断",
      evidence: "penalty 9.2/10",
      relatedMemory: "",
      suggestion: "清除 AI 套话",
    }

    const bothBlocked = await runUnifiedMechanicalGate(
      {
        projectPath: "/proj",
        text: "林七在雨夜里推开院门。",
        chapterNumber: 5,
        extraP1Results: [p1Error],
      },
      makeBaseDeps({ runContinuityPreflight: async () => [p0Error] }),
    )
    expect(bothBlocked.verdict).toBe("fail")
    expect(bothBlocked.blockingGate).toBe("consistency")
    expect(bothBlocked.summary.blockingGate).toBe("consistency")
    expect(bothBlocked.summary.p0ErrorCount).toBe(1)
    expect(bothBlocked.summary.p1ErrorCount).toBe(1)
    expect(bothBlocked.summary.p2Status).toBe("pending")
    expect(bothBlocked.dedupedIssues[0]?.priority).toBe("P0")

    const p1OnlyBlocked = await runUnifiedMechanicalGate(
      {
        projectPath: "/proj",
        text: "雨水顺着青瓦滚落庭院。",
        chapterNumber: 5,
        extraP1Results: [p1Error],
      },
      makeBaseDeps(),
    )
    expect(p1OnlyBlocked.verdict).toBe("fail")
    expect(p1OnlyBlocked.blockingGate).toBe("anti_ai")
    expect(p1OnlyBlocked.summary.p2Status).toBe("pending")
  })

  it("支持 7 守卫细粒度开关隔离：关闭对应守卫时跳过读盘与判定，开启时准确拦截", async () => {
    const readFileText = makeMissingReadFile({
      "/.novel/book-rules.json": JSON.stringify({
        version: "1.0",
        prohibitions: ["现代激光枪"],
        allowedDeviations: [],
      }),
      "/.novel/invariants.json": JSON.stringify({
        version: "1.0",
        chapterRangeProhibitions: [
          {
            id: "ban-early-sword",
            name: "前10章尚未获得断星剑",
            forbiddenTerms: ["断星剑"],
            chapterRange: [1, 10],
            severity: "P0",
          },
        ],
      }),
    })

    const text = "他举起现代激光枪与断星剑冲出峡谷。"
    const allOn = await runUnifiedMechanicalGate(
      { projectPath: "/proj", text, chapterNumber: 4 },
      makeBaseDeps({ readFileText }),
    )
    expect(allOn.blockingGate).toBe("consistency")
    expect(allOn.bookRulesReviewResults.some((r) => r.evidence.includes("现代激光枪"))).toBe(true)
    expect(allOn.invariantsReviewResults.some((r) => r.message.includes("ban-early-sword"))).toBe(true)

    const selectivelyOff = await runUnifiedMechanicalGate(
      {
        projectPath: "/proj",
        text,
        chapterNumber: 4,
        guards: {
          bookRules: false,
          declarativeInvariants: false,
        },
      },
      makeBaseDeps({ readFileText }),
    )
    expect(selectivelyOff.bookRulesReviewResults).toEqual([])
    expect(selectivelyOff.invariantsReviewResults).toEqual([])
    expect(selectivelyOff.enabledGuards.bookRules).toBe(false)
    expect(selectivelyOff.enabledGuards.declarativeInvariants).toBe(false)
  })

  it("损坏规则文件触发 Fail-Closed P0 阻断，且 dedupeMechanicalIssues 维持 P0 > P1 与严重度稳定排序", async () => {
    const readFileText = makeMissingReadFile({
      "/.novel/invariants.json": "{broken-json",
    })
    const res = await runUnifiedMechanicalGate(
      { projectPath: "/proj", text: "风雪拍打着残破的门板。", chapterNumber: 2 },
      makeBaseDeps({ readFileText }),
    )
    expect(res.blockingGate).toBe("consistency")
    expect(res.loadFailures.some((f) => f.relatedMemory === ".novel/invariants.json")).toBe(true)

    const deduped = dedupeMechanicalIssues([
      { priority: "P1", gate: "anti_ai", severity: "error", type: "anti_ai", message: "m1", evidence: "e1", suggestion: "s1" },
      { priority: "P0", gate: "consistency", severity: "warning", type: "consistency_mechanical", message: "m0", evidence: "e0", suggestion: "s0" },
      { priority: "P0", gate: "consistency", severity: "error", type: "consistency_mechanical", message: "m0", evidence: "e0", suggestion: "s0" },
    ])
    expect(deduped).toHaveLength(2)
    expect(deduped[0]).toMatchObject({ priority: "P0", severity: "error", message: "m0" })
    expect(deduped[1]).toMatchObject({ priority: "P1", severity: "error", message: "m1" })
  })

  it("Issue #209-5: 接入 PipelineRecipe/GenreProfile，且默认时空守卫自动读取上章 previousTimestampHours 捕跨章时间倒流", async () => {
    const readFileText = makeMissingReadFile({
      "/.novel/workflow-config.json": JSON.stringify({
        version: 1,
        updatedAt: "2026-12-30T00:00:00Z",
        workflowModeOverride: null,
        stageSettings: {},
        disabledSkillStages: [],
        disabledHookIds: [],
        templateOverrides: {},
        consistencyHardGateLocked: true,
        recipe: {
          schemaVersion: 1,
          id: "recipe-historical-1",
          name: "古风历史配方",
          genreProfileId: "historical",
          consistencyHardGateLocked: true,
        },
      }),
      "/.novel/world-topology.json": JSON.stringify({
        version: 1,
        updatedAt: "2026-12-30T00:00:00Z",
        locations: [{ id: "peak", name: "青云峰" }],
        routes: [],
        injuryDebuffs: [],
      }),
      "/QM/chapters/第62章.md": "第八日午初，林渊在青云峰点检账簿。",
    })

    const res = await runUnifiedMechanicalGate(
      {
        projectPath: "/proj",
        text: "第八日巳初过半，林渊重新步入青云峰正堂。",
        chapterNumber: 63,
      },
      makeBaseDeps({
        readFileText,
        listChapters: vi.fn(async () => [
          { name: "第62章.md", path: "/proj/QM/chapters/第62章.md" },
        ]),
      }),
    )

    expect(res.resolvedRecipe?.recipe.id).toBe("recipe-historical-1")
    expect(res.genreProfile?.id).toBe("historical")
    expect(res.resolvedGenre).toBeTruthy()
    expect(res.blockingGate).toBe("consistency")
    expect(res.spatiotemporalP0Results.some((r) => r.message.includes("timeline_regression"))).toBe(true)
  })
})
