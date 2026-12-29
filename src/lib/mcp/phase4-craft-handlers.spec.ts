// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"

const hoisted = vi.hoisted(() => ({
  auditSetupPayoffSufficiency: vi.fn(),
  linkCausalChain: vi.fn(),
  auditCommercialConversion: vi.fn(),
  analyzeSceneInfoDelta: vi.fn(),
}))

vi.mock("@/lib/novel/planning", () => ({
  auditSetupPayoffSufficiency: hoisted.auditSetupPayoffSufficiency,
  linkCausalChain: hoisted.linkCausalChain,
}))

vi.mock("@/lib/novel/review", () => ({
  auditCommercialConversion: hoisted.auditCommercialConversion,
  analyzeSceneInfoDelta: hoisted.analyzeSceneInfoDelta,
}))

import {
  handleAuditCommercialConversion,
  handleAuditSetupPayoffSufficiency,
  handlePlanningLinkCausalChain,
  handleReviewSceneInfoDelta,
} from "./phase4-craft-handlers"

const PROJECT = "E:/NovelBridge"

describe("phase4-craft-handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("forwards audit.setup_payoff_sufficiency payload cleanly", async () => {
    hoisted.auditSetupPayoffSufficiency.mockResolvedValue({
      sufficiencyScore: 88,
      deusExMachinaRiskScore: 12,
      riskLevel: "low",
      unanchoredPayoffs: [],
      prePlantingSuggestions: [],
    })

    const res = await handleAuditSetupPayoffSufficiency(
      { climaxChapters: [12, 24], minSetupLeadChapters: 3 },
      PROJECT,
    )

    expect(hoisted.auditSetupPayoffSufficiency).toHaveBeenCalledWith(PROJECT, {
      climaxChapters: [12, 24],
      minSetupLeadChapters: 3,
    })
    expect(res.ok).toBe(true)
    expect(res.zeroLlm).toBe(true)
    expect(res.sufficiencyScore).toBe(88)
  })

  it("validates and forwards planning.link_causal_chain", async () => {
    hoisted.linkCausalChain.mockResolvedValue({
      created: true,
      totalLinks: 1,
      link: { id: "c1", setupChapter: 2, payoffChapter: 10 },
    })

    const res = await handlePlanningLinkCausalChain(
      {
        setupChapter: 2,
        setupSummary: "发现残缺密诏",
        catalystChapter: 6,
        catalystSummary: "钦差密访核验印泥",
        payoffChapter: 10,
        payoffSummary: "当庭亮出密诏逆转局势",
        entities: ["林渊", "密诏"],
        status: "planted",
      },
      PROJECT,
    )

    expect(hoisted.linkCausalChain).toHaveBeenCalledWith(PROJECT, {
      setupChapter: 2,
      setupSummary: "发现残缺密诏",
      catalystChapter: 6,
      catalystSummary: "钦差密访核验印泥",
      payoffChapter: 10,
      payoffSummary: "当庭亮出密诏逆转局势",
      entities: ["林渊", "密诏"],
      status: "planted",
    })
    expect(res.ok).toBe(true)

    await expect(
      handlePlanningLinkCausalChain(
        { setupChapter: 2, setupSummary: "x", payoffChapter: 5, payoffSummary: "y", status: "bogus" },
        PROJECT,
      ),
    ).rejects.toThrow(/status/)
  })

  it("forwards setupNodeId / catalystNodeId / payoffNodeId for F-03 cross-edge DAG checks", async () => {
    hoisted.linkCausalChain.mockResolvedValue({
      created: true,
      totalLinks: 2,
      link: { id: "c2", setupChapter: 2, payoffChapter: 10, setupNodeId: "node-a", payoffNodeId: "node-b" },
    })

    const res = await handlePlanningLinkCausalChain(
      {
        setupChapter: 2,
        setupSummary: "伏笔A",
        payoffChapter: 10,
        payoffSummary: "反转B",
        setupNodeId: "  node-a  ",
        catalystNodeId: " node-mid ",
        payoffNodeId: "node-b",
      },
      PROJECT,
    )

    expect(hoisted.linkCausalChain).toHaveBeenCalledWith(PROJECT, {
      setupChapter: 2,
      setupSummary: "伏笔A",
      payoffChapter: 10,
      payoffSummary: "反转B",
      setupNodeId: "node-a",
      catalystNodeId: "node-mid",
      payoffNodeId: "node-b",
    })
    expect(res.ok).toBe(true)

    await expect(
      handlePlanningLinkCausalChain(
        { setupChapter: 2, setupSummary: "x", payoffChapter: 5, payoffSummary: "y", setupNodeId: 123 },
        PROJECT,
      ),
    ).rejects.toThrow(/setupNodeId/)
  })

  it("validates platform & chapter range for audit.commercial_conversion", async () => {
    hoisted.auditCommercialConversion.mockResolvedValue({
      platform: "tomato",
      overallConversionScore: 84,
      overallStatus: "pass",
    })

    const res = await handleAuditCommercialConversion(
      { platform: "tomato", protagonistName: "林渊", fromChapter: 1, toChapter: 35, paywallChapter: 60 },
      PROJECT,
    )
    expect(hoisted.auditCommercialConversion).toHaveBeenCalledWith(PROJECT, {
      platform: "tomato",
      protagonistName: "林渊",
      fromChapter: 1,
      toChapter: 35,
      paywallChapter: 60,
    })
    expect(res.ok).toBe(true)

    await expect(
      handleAuditCommercialConversion({ platform: "invalid" }, PROJECT),
    ).rejects.toThrow(/platform/)
    await expect(
      handleAuditCommercialConversion({ fromChapter: 30, toChapter: 10 }, PROJECT),
    ).rejects.toThrow(/fromChapter/)
  })

  it("validates chapterNumber and forwards review.scene_info_delta", async () => {
    hoisted.analyzeSceneInfoDelta.mockResolvedValue({
      chapterNumber: 10,
      sceneCount: 3,
      subtextDensity: 72,
      dramaticIronyTurnCount: 2,
      waterScenes: [],
    })

    const res = await handleReviewSceneInfoDelta(
      { chapterNumber: 10, content: "正文示例", povCharacter: "林渊", priorWindowChapters: 5 },
      PROJECT,
    )
    expect(hoisted.analyzeSceneInfoDelta).toHaveBeenCalledWith(PROJECT, {
      chapterNumber: 10,
      content: "正文示例",
      povCharacter: "林渊",
      priorWindowChapters: 5,
    })
    expect(res.ok).toBe(true)

    await expect(handleReviewSceneInfoDelta({}, PROJECT)).rejects.toThrow(/chapterNumber/)
  })
})
