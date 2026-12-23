// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import {
  diagnoseFirstEvidenceLoss,
  mcnemarExactPValue,
} from "./retrieval-funnel-diagnostics"
import {
  buildSlotManifest,
  createRetrievalTrace,
  diagnoseTraceEvidenceLoss,
  markHitRejection,
} from "./retrieval-trace"
import {
  buildConflictExplanationContextBlock,
  checkCanonPreWrite,
  type CanonConflictResolution,
} from "../canon/canon-pre-write-gate"
import { lintOpenKbWiki } from "../canon/openkb-linter"

describe("W1-6: retrieval funnel diagnostics, exact McNemar guard & conflict explanation resolution", () => {
  it("diagnoseFirstEvidenceLoss attributes first disappearance stage and flags non-monotonic funnels", () => {
    const report = diagnoseFirstEvidenceLoss(["g-miss", "g-dedup", "g-filter", "g-rerank", "g-budget", "g-keep"], [
      { stage: "recall", keptIds: ["g-dedup", "g-filter", "g-rerank", "g-budget", "g-keep"], droppedCount: 0 },
      { stage: "dedup", keptIds: ["g-filter", "g-rerank", "g-budget", "g-keep"], droppedCount: 1 },
      { stage: "pov_filter", keptIds: ["g-rerank", "g-budget", "g-keep"], droppedCount: 1 },
      { stage: "rerank_topK", keptIds: ["g-budget", "g-keep"], droppedCount: 1 },
      { stage: "budget_pack", keptIds: ["g-keep"], droppedCount: 1 },
    ])
    expect(report.monotonicValid).toBe(true)
    expect(report.monotonicViolations).toEqual([])
    expect(report.retainedCount).toBe(1)
    expect(report.lostCount).toBe(5)
    expect(report.byStage).toEqual({
      not_retrieved: 1,
      dedup: 1,
      filter: 1,
      rerank: 1,
      budget: 1,
      retained: 1,
    })

    // 非单调漏斗（后一阶段凭空出现新 ID）必须被显式检出
    const invalid = diagnoseFirstEvidenceLoss(["a"], [
      { stage: "recall", keptIds: ["a"], droppedCount: 0 },
      { stage: "rerank", keptIds: ["a", "ghost-id"], droppedCount: 0 },
    ])
    expect(invalid.monotonicValid).toBe(false)
    expect(invalid.monotonicViolations).toEqual([
      { stage: "rerank", previousStage: "recall", unexpectedIds: ["ghost-id"] },
    ])

    // RetrievalTraceEntry.funnel 桥接
    const trace = createRetrievalTrace({
      traceId: "t-1",
      chapter: 5,
      query: "玄铁剑",
      channel: "hybrid",
      hits: [{ sourceId: "g-keep", sourceType: "memory", score: 0.9 }],
      latencyMs: 12,
      funnel: [{ stage: "recall", keptIds: ["g-keep"], droppedCount: 0 }],
    })
    expect(diagnoseTraceEvidenceLoss(["g-keep", "g-absent"], trace).byStage).toMatchObject({
      retained: 1,
      not_retrieved: 1,
    })
    expect(diagnoseTraceEvidenceLoss(["x"], { funnel: undefined }).byStage.not_retrieved).toBe(1)
  })

  it("mcnemarExactPValue computes exact two-sided binomial p-values for small and large discordant counts", () => {
    expect(mcnemarExactPValue(0, 0)).toBe(1)
    expect(mcnemarExactPValue(5, 5)).toBe(1)
    // b=10, c=0 -> 2 * (0.5^10) = 2 / 1024 = 0.001953125
    expect(mcnemarExactPValue(10, 0)).toBeCloseTo(2 / 1024, 10)
    // b=0, c=10 对称性
    expect(mcnemarExactPValue(0, 10)).toBeCloseTo(2 / 1024, 10)
    // 大样本 n > 170 走对数二项无溢出
    const largeP = mcnemarExactPValue(200, 10)
    expect(largeP).toBeGreaterThan(0)
    expect(largeP).toBeLessThan(1e-30)
    expect(mcnemarExactPValue(5, 5)).toBe(1)
    expect(mcnemarExactPValue(-3, Number.NaN)).toBe(1)
  })

  it("checkCanonPreWrite groups state by structured code and supports confirmed explanation resolutions + context bypass", () => {
    const explanation: CanonConflictResolution = {
      kind: "explanation",
      reason: "林渊对外伪装为散修，实为青云宗暗桩（第三章伏笔）。",
      keptFactIds: ["e-existing", "e-new"],
      confirmedByAuthor: true,
    }
    const baseInput = {
      existingEdges: [
        { id: "e-existing", sourceId: "林渊", targetId: "青云宗", predicate: "所属势力", validAt: 1, invalidAt: null },
      ],
      newEdges: [
        { id: "e-new", sourceId: "林渊", targetId: "散修", predicate: "所属势力", validAt: 3, invalidAt: null },
      ],
    }

    // 未登记解释裁决时：block 模式下严格 BLOCK
    const blocked = checkCanonPreWrite(baseInput, { mode: "block" })
    expect(blocked.state).toBe("BLOCK")
    expect(blocked.conflicts[0]?.code).toBe("block_endpoint_conflict")

    // 登记作者确认的 explanation 裁决后：放行并透传 resolvedExplanations
    const explained = checkCanonPreWrite(
      { ...baseInput, resolutions: [explanation] },
      { mode: "block" },
    )
    expect(explained.state).toBe("PASS")
    expect(explained.conflicts).toHaveLength(0)
    expect(explained.resolvedExplanations).toEqual([explanation])

    // 未确认（confirmedByAuthor: false 或缺省 undefined）不得自动放行 BLOCK（严格 Fail-Closed）
    const unconfirmedFalse = checkCanonPreWrite(
      { ...baseInput, resolutions: [{ ...explanation, confirmedByAuthor: false }] },
      { mode: "block" },
    )
    expect(unconfirmedFalse.state).toBe("BLOCK")
    const unconfirmedOmitted = checkCanonPreWrite(
      {
        ...baseInput,
        resolutions: [
          {
            kind: "explanation",
            reason: "未显式确认的草稿解释",
            keptFactIds: ["e-existing", "e-new"],
          },
        ],
      },
      { mode: "block" },
    )
    expect(unconfirmedOmitted.state).toBe("BLOCK")

    // 单侧命中 keptFactIds（仅旧边在列、新幻觉边不在列）绝不得旁路 P0 BLOCK
    const singleSidedBlocked = checkCanonPreWrite(
      {
        ...baseInput,
        newEdges: [{ ...baseInput.newEdges[0]!, id: "e-hallucinated" }],
        resolutions: [explanation],
      },
      { mode: "block" },
    )
    expect(singleSidedBlocked.state).toBe("BLOCK")

    // 上下文旁路注入：仅 confirmedByAuthor === true 且命中 keptFactIds 时注入解释段
    const ctxBlock = buildConflictExplanationContextBlock(["e-new"], [explanation, explanation])
    expect(ctxBlock).toContain("已确认设定解释")
    expect(ctxBlock).toContain("暗桩")
    expect(
      buildConflictExplanationContextBlock(["e-new"], [
        { kind: "explanation", reason: "未确认解释", keptFactIds: ["e-new"] },
      ]),
    ).toBe("")
    expect(buildConflictExplanationContextBlock(["unrelated"], [explanation])).toBe("")
    expect(buildConflictExplanationContextBlock([], [explanation])).toBe("")
    expect(buildConflictExplanationContextBlock(["e-new"], [{ ...explanation, reason: "   " }])).toBe("")
  })

  it("openkb-linter attaches confirmed conflict explanation resolution and downgrades error to warn", () => {
    const pages = [
      {
        path: "wiki/characters/linyuan.md",
        content: [
          "---",
          "type: character",
          "title: 林渊",
          "updated: 2026-08-01",
          "valid_from: 10",
          "valid_until: 5",
          "---",
          "与 [[青云宗]] 有关。",
        ].join("\n"),
      },
      {
        path: "wiki/orgs/qingyun.md",
        content: "---\ntype: org\ntitle: 青云宗\nupdated: 2026-08-01\n---\n[[林渊]] 所在宗门。",
      },
    ]

    const rawReport = lintOpenKbWiki(pages, { today: "2026-08-10" })
    const rawIssue = rawReport.issues.find((i) => i.dimension === "contradictory_metadata")
    expect(rawIssue?.severity).toBe("error")

    // 缺省 confirmedByAuthor (undefined) 不得降级 error（Fail-Closed）
    const unconfirmedLint = lintOpenKbWiki(pages, {
      today: "2026-08-10",
      conflictResolutions: [
        {
          kind: "explanation",
          reason: "未确认的草稿解释",
          keptFactIds: ["wiki/characters/linyuan.md"],
        },
      ],
    })
    const unconfirmedIssue = unconfirmedLint.issues.find((i) => i.dimension === "contradictory_metadata")
    expect(unconfirmedIssue?.severity).toBe("error")
    expect(unconfirmedIssue?.resolution).toBeUndefined()

    const explainedReport = lintOpenKbWiki(pages, {
      today: "2026-08-10",
      conflictResolutions: [
        {
          kind: "explanation",
          reason: "时间倒流秘境剧情设定，valid_from > valid_until 为刻意反转。",
          keptFactIds: ["wiki/characters/linyuan.md"],
          confirmedByAuthor: true,
        },
      ],
    })
    const explainedIssue = explainedReport.issues.find((i) => i.dimension === "contradictory_metadata")
    expect(explainedIssue?.severity).toBe("warn")
    expect(explainedIssue?.resolution?.kind).toBe("explanation")

    // 按 issue.target 匹配（path 不在 keptFactIds）且同批次含非 contradictory_metadata issue（orphan_entry）跳过
    const pagesWithOrphan = [
      ...pages,
      {
        path: "wiki/items/orphan.md",
        content: "---\ntype: item\ntitle: 孤立玉佩\nupdated: 2026-08-01\n---\n无链接。",
      },
    ]
    const byTargetReport = lintOpenKbWiki(pagesWithOrphan, {
      today: "2026-08-10",
      conflictResolutions: [
        {
          kind: "explanation",
          reason: "按 target 命中说明",
          keptFactIds: [explainedIssue?.target ?? "valid_from/valid_until"],
          confirmedByAuthor: true,
        },
      ],
    })
    const byTargetIssue = byTargetReport.issues.find((i) => i.dimension === "contradictory_metadata")
    expect(byTargetIssue?.severity).toBe("warn")

    // retrieval-trace 排序与非匹配 traceId 分支覆盖
    const manifest = buildSlotManifest(
      [
        { slot: "slot-b", sourceIds: ["src-z", "src-a"] },
        { slot: "slot-a", sourceIds: ["src-1"] },
      ],
      [{ sourceId: "src-a", score: 0.9 }],
    )
    expect(manifest.map((m) => `${m.slot}:${m.sourceId}`)).toEqual(["slot-a:src-1", "slot-b:src-a", "slot-b:src-z"])
    const t1 = createRetrievalTrace({
      traceId: "trace-1",
      chapter: 1,
      channel: "write",
      query: "q",
      hits: [{ sourceId: "s1", sourceType: "memory", score: 0.8 }],
      latencyMs: 5,
    })
    const untouched = markHitRejection([t1], "other-trace-id", "s1", { reason: "budget" })
    expect(untouched[0]?.hits[0]?.rejection).toBeUndefined()
  })
})
