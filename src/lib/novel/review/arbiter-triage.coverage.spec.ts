// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  buildHotFixRepairDirective,
  compactStoreSummaryZeroLlm,
  estimateCjkTokens,
  triageInterventionScope,
  type CompactableStoreEntry,
} from "./arbiter-triage"

describe("arbiter-triage (Wave 30 branch coverage)", () => {
  it("compactStoreSummaryZeroLlm 字符串模式覆盖默认选项、多行裁剪、单超长行无前缀截断与多行后再截断", () => {
    // 缺省 options -> maxTokens 默认 1200
    const shortRes = compactStoreSummaryZeroLlm("第一行摘要\n第二行摘要")
    expect(shortRes.droppedCount).toBe(0)
    expect(shortRes.compactedText).toBe("第一行摘要\n第二行摘要")
    expect(shortRes.zeroLlm).toBe(true)

    // 多行超预算：逐行丢弃早期行后带前缀且末行不超预算
    const multiLines = Array.from(
      { length: 8 },
      (_, i) => `第${i + 1}章林澈在雾港码头调查线索并遭遇伏击后脱身。`,
    ).join("\n")
    const multiRes = compactStoreSummaryZeroLlm(multiLines, { maxTokens: 40 })
    expect(multiRes.droppedCount).toBeGreaterThan(0)
    expect(multiRes.compactedText).toContain("[早期历史已零LLM压缩省略")
    expect(multiRes.compactedTokens).toBeLessThanOrEqual(40)

    // 单超长行（无换行）：kept.length === 1 不丢行，droppedCount === 0 无前缀，触发 while 字符截断
    const singleHugeLine = "林澈独自穿行在雾气弥漫的青石长街尽头寻找失落的青铜钥匙与旧日信笺。".repeat(12)
    const singleRes = compactStoreSummaryZeroLlm(singleHugeLine, { maxTokens: 40 })
    expect(singleRes.droppedCount).toBe(0)
    expect(singleRes.compactedText).not.toContain("[早期历史已零LLM压缩省略")
    expect(singleRes.compactedTokens).toBeLessThanOrEqual(40)
    expect(estimateCjkTokens(singleRes.compactedText)).toBe(singleRes.compactedTokens)

    // 多行且末行依然超长：同时触发丢行与前缀+截断循环
    const multiHuge = `早期短行一\n早期短行二\n${singleHugeLine}`
    const multiHugeRes = compactStoreSummaryZeroLlm(multiHuge, { maxTokens: 40 })
    expect(multiHugeRes.droppedCount).toBe(2)
    expect(multiHugeRes.compactedTokens).toBeLessThanOrEqual(40)
  })

  it("compactStoreSummaryZeroLlm 条目模式覆盖缺省章号/正文、stateChanges 缺省 entity/change 与无变更早期条目", () => {
    const entries: CompactableStoreEntry[] = [
      // 无 chapterNumber / 无 chapter / 无 happened / 无 summary / 无 stateChanges
      {},
      // 无章号，stateChanges 含空对象与部分字段对象（排序时同时命中 a/b ?? 0）
      {
        summary: "早期条目仅含 summary 且无变更列表",
      },
      {
        chapter: 2,
        summary: "早期有变更条目",
        stateChanges: [{}, { entity: "林澈" }, { change: "获得钥匙" }, "字符串变更"],
      },
      // 最近高保真条目（章号最大以确保 chapter=2 落入早期浓缩区）
      {
        chapter: 5,
        stateChanges: [{}],
        keyReveals: ["发现暗门"],
        endingHook: "门后传来脚步声",
      },
    ]

    const res = compactStoreSummaryZeroLlm(entries, { preserveLatestCount: 1 })
    expect(res.compactedText).toContain("[第0章]")
    expect(res.compactedText).toContain("早期条目仅含 summary 且无变更列表")
    expect(res.compactedText).toContain("变更(:；林澈:)")
    expect(res.compactedText).toContain("揭示(发现暗门)")
    expect(res.compactedText).toContain("钩子(门后传来脚步声)")
    expect(res.preservedChapters).toEqual([2, 5])

    // 额外验证 recentLines 中缺省章号回退 0
    const recentNoCh = compactStoreSummaryZeroLlm([{}], { preserveLatestCount: 1 })
    expect(recentNoCh.compactedText).toBe("[第0章] ")
    expect(recentNoCh.preservedChapters).toEqual([])

    // 单条超长数组条目触发末尾按比例+逐字裁剪循环
    const giantEntryRes = compactStoreSummaryZeroLlm(
      [{ chapterNumber: 1, happened: "青石古镇雨夜追凶线索交错难辨。".repeat(25) }],
      { maxTokens: 40 },
    )
    expect(giantEntryRes.compactedTokens).toBeLessThanOrEqual(40)
  })

  it("triageInterventionScope 与 buildHotFixRepairDirective 覆盖缺省 issues/severity/message、结构型无 message 回退 typ 与空 targetDesc 默认摘要", () => {
    // 缺省 issues -> none；普通 userRequest 既非结构性也非热修词 -> none
    const emptyTriage = triageInterventionScope({})
    expect(emptyTriage.scope).toBe("none")
    const neutralReqTriage = triageInterventionScope({ userRequest: "查看本章整体氛围" })
    expect(neutralReqTriage.scope).toBe("none")

    // 无 severity（回退 warning）、无 message（回退 ""）、无 evidence -> hot_fix 且 scopeSummary 回退默认文案
    const bareIssueTriage = triageInterventionScope({ issues: [{}] })
    expect(bareIssueTriage.scope).toBe("hot_fix")
    expect(bareIssueTriage.hotFixTargets).toEqual([])
    expect(bareIssueTriage.directive).toContain("1. ")

    // error + 结构型 type + 缺省 message -> structuralSignals 回退 typ
    const structuralNoMsg = triageInterventionScope({
      issues: [{ severity: "error", type: "timeline_consistency" }],
    })
    expect(structuralNoMsg.scope).toBe("revise")
    expect(structuralNoMsg.structuralSignals).toEqual(["timeline_consistency"])

    // buildHotFixRepairDirective 覆盖全缺省与全字段 issue，以及非 hot_fix 返回空串
    const directive = buildHotFixRepairDirective(
      { scope: "hot_fix", reason: "r", hotFixTargets: [], structuralSignals: [], directive: "" },
      [
        {},
        { evidence: "第2段", message: "重复用词", suggestion: "替换为更克制动词" },
      ],
    )
    expect(directive).toContain("1. ")
    expect(directive).toContain("2. [定位: 第2段] 重复用词（建议：替换为更克制动词）")
    expect(buildHotFixRepairDirective(emptyTriage, [])).toBe("")
  })
})
