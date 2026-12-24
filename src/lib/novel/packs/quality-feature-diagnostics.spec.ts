// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import { combinePacks, runRuleStack } from "../governance/rule-stack"
import { buildQualityFeatureRules } from "./quality-feature-diagnostics"
import { createQualitySixDimPack } from "./quality-six-dim-pack"
import { composeCoreRulePacks, precomputeTextFeatures } from "./shared-text-features"

function evalRuleMessage(text: string, ruleId: string, genre?: string): string {
  const features = precomputeTextFeatures(text)
  const rules = buildQualityFeatureRules(features, genre)
  const rule = rules.find((r) => r.id === ruleId)
  expect(rule).toBeDefined()
  const findings = rule!.run({ isFinale: false })
  expect(findings).toHaveLength(1)
  return findings[0]!.message
}

function extractCount(message: string): number {
  const match = message.match(/(\d+)\s*处/)
  expect(match).not.toBeNull()
  return Number(match![1])
}

describe("quality-feature-diagnostics multi-genre anchors", () => {
  it("scores non-zero scene_craft, worldbuilding_immersion, and sensory anchors across urban, scifi, mystery, and xianxia without requiring genre", () => {
    const samples: ReadonlyArray<{ label: string; text: string }> = [
      {
        label: "urban",
        text:
          "沈明刷过门禁卡走出写字楼电梯，荧光灯下空气里飘着淡淡的咖啡香。他在会议室摊开股权合同与服务器报表，盯着工牌与热搜截图眉头紧锁。",
      },
      {
        label: "scifi",
        text:
          "气闸缓缓闭合，舱壁透出幽暗蓝光，空气里带着臭氧味。指挥官在舰桥控制室启动神经接口，将算力与能源核心全部切入跃迁协议，全息星舰图在眼前展开。",
      },
      {
        label: "mystery",
        text:
          "审讯室灯光惨白，地下室档案室还残留着潮湿霉味。法医将尸检报告、指纹物证、监控录像与不在场证明笔录一并摊开在案卷袋旁。",
      },
      {
        label: "xianxia",
        text:
          "青石阶梯尽头是宗门祠堂，微光穿过夜色落在冷光凛冽的铁剑上。长老取出青铜令牌与灵石，在丹炉旁布下符箓法阵。",
      },
    ]

    for (const sample of samples) {
      const sceneMsg = evalRuleMessage(sample.text, "quality-feature.scene-craft")
      const worldMsg = evalRuleMessage(sample.text, "quality-feature.worldbuilding-immersion")
      const sensoryMsg = evalRuleMessage(sample.text, "quality-feature.description-vividness")

      expect(extractCount(sceneMsg), `${sample.label} scene_craft`).toBeGreaterThanOrEqual(2)
      expect(extractCount(worldMsg), `${sample.label} worldbuilding`).toBeGreaterThanOrEqual(3)
      expect(extractCount(sensoryMsg), `${sample.label} sensory`).toBeGreaterThanOrEqual(1)
    }
  })

  it("activates genre-specific extended anchors when genre is provided while keeping base anchors intact", () => {
    const urbanSpecialized =
      "她在候机厅的落地窗前喝完冰咖啡，翻看着竞标书、营收审计报告与持股协议。"
    const scifiSpecialized =
      "穿梭机降落在停机坪，冷白光照亮生态穹顶，工程师校对着曲率轨道炮与量子密钥。"
    const mysterySpecialized =
      "法医室里飘着寒风与快门声，痕检员将DNA检验报告、弹道分析与搜查令归入证物室。"
    const xianxiaSpecialized =
      "演武场外灵气翻涌，弟子手握玉简与飞剑，在山门大殿前迎候宗主圣旨。"

    expect(extractCount(evalRuleMessage(urbanSpecialized, "quality-feature.scene-craft", "都市"))).toBeGreaterThanOrEqual(2)
    expect(extractCount(evalRuleMessage(urbanSpecialized, "quality-feature.worldbuilding-immersion", "urban"))).toBeGreaterThanOrEqual(3)
    expect(extractCount(evalRuleMessage(urbanSpecialized, "quality-feature.scene-craft", "romance"))).toBeGreaterThanOrEqual(2)
    expect(extractCount(evalRuleMessage(urbanSpecialized, "quality-feature.worldbuilding-immersion", "romance"))).toBeGreaterThanOrEqual(3)

    expect(extractCount(evalRuleMessage(scifiSpecialized, "quality-feature.scene-craft", "科幻"))).toBeGreaterThanOrEqual(2)
    expect(extractCount(evalRuleMessage(scifiSpecialized, "quality-feature.worldbuilding-immersion", "sci-fi"))).toBeGreaterThanOrEqual(3)

    expect(extractCount(evalRuleMessage(mysterySpecialized, "quality-feature.scene-craft", "悬疑"))).toBeGreaterThanOrEqual(2)
    expect(extractCount(evalRuleMessage(mysterySpecialized, "quality-feature.worldbuilding-immersion", "mystery"))).toBeGreaterThanOrEqual(3)

    expect(extractCount(evalRuleMessage(xianxiaSpecialized, "quality-feature.scene-craft", "仙侠"))).toBeGreaterThanOrEqual(2)
    expect(extractCount(evalRuleMessage(xianxiaSpecialized, "quality-feature.worldbuilding-immersion", "xianxia"))).toBeGreaterThanOrEqual(3)

    // 传入 genre 同时保留跨题材通用锚点（如都市文中仍出现“灯光”“走廊”）
    const mixedUrban = "走廊灯光暗淡，他在律所工位核对转账记录与合同。"
    expect(extractCount(evalRuleMessage(mixedUrban, "quality-feature.scene-craft", "都市"))).toBeGreaterThanOrEqual(3)
    expect(extractCount(evalRuleMessage(mixedUrban, "quality-feature.worldbuilding-immersion", "都市"))).toBeGreaterThanOrEqual(2)
  })

  it("threads optional genre cleanly through createQualitySixDimPack and composeCoreRulePacks", () => {
    const text = "穿梭机驶离停机坪，工程师校准曲率星门与量子密钥，屏幕闪过冷白光。"
    const features = precomputeTextFeatures(text)

    const pack = createQualitySixDimPack({ results: {}, features, genre: "科幻" })
    const res = runRuleStack(combinePacks([pack]), { isFinale: false })
    const worldFinding = res.allFindings.find((f) => f.ruleId === "quality-feature.worldbuilding-immersion")
    expect(worldFinding).toBeDefined()
    expect(extractCount(worldFinding!.message)).toBeGreaterThanOrEqual(3)

    const corePacks = composeCoreRulePacks({ chapterContent: text, genre: "科幻", antiAiMode: "off" })
    const coreRes = runRuleStack(combinePacks(corePacks), { isFinale: false })
    const coreScene = coreRes.allFindings.find((f) => f.ruleId === "quality-feature.scene-craft")
    expect(coreScene).toBeDefined()
    expect(extractCount(coreScene!.message)).toBeGreaterThanOrEqual(2)
  })
})
