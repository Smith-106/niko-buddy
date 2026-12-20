// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"

afterEach(() => {
  vi.doUnmock("./anti-ai-seeds.generated.json")
  vi.doUnmock("./anti-ai-corpus-fs")
  vi.resetModules()
})

describe("anti-ai-candidate-pool w30 coverage branches", () => {
  it("detectNGramOverlap 与 detectPunctuationFingerprint 覆盖 excludeSelfLayer=ai/human 留一法全分支", async () => {
    vi.resetModules()
    vi.doMock("../anti-ai-seeds.generated.json", () => ({
      default: {
        batchIds: ["b-w30"],
        samples: [
          {
            file: "dir/ai-1.txt",
            genre: "xuanhuan",
            layer: "ai",
            words: 90,
            text: "林澈握紧长剑，心中五味杂陈。夜风吹过古道，空气仿佛凝固。总而言之，这一切仿佛都在冥冥之中注定，他不禁深吸一口气，目光坚定地望向远方的山巅，内心涌起难以言喻的复杂情绪。",
          },
          {
            file: "dir/human-1.txt",
            genre: "xuanhuan",
            layer: "human",
            words: 60,
            text: "雨点砸在瓦片上！他推开门问道？院里只剩半截湿透的竹竿！灶台还留着半碗冷粥，他端起来灌了一口，顺手拎起墙角生锈的柴刀往巷口走去。",
          },
        ],
      },
    }))
    vi.doMock("./anti-ai-corpus-fs", () => ({
      resolveDefaultCorpusRoot: () => null,
      loadCorpusLayer: () => [],
    }))

    const { AntiAiCandidatePool } = await import("./anti-ai-candidate-pool")
    const pool = new AntiAiCandidatePool()
    const loaded = await pool.loadCorpus()
    expect(loaded.ai).toHaveLength(1)
    expect(loaded.human).toHaveLength(1)

    // 1) nGramOverlap: excludeSelfLayer="human" 覆盖 L440 与 L449
    const ngHuman = pool.detectNGramOverlap("雨点砸在瓦片上！他推开门问道？院里只剩半截湿透的竹竿！", {
      excludeSelfLayer: "human",
    })
    expect(ngHuman.factor).toBe("nGramOverlap")
    expect(ngHuman.value).toBeGreaterThanOrEqual(0)

    // 2) punctuationFingerprint: excludeSelfLayer="ai" 且 effAiTotal > 0（同时命中存在与缺省标点键 ?? 0）
    const pfAiPartial = pool.detectPunctuationFingerprint("林澈抬眼，又叹息！", {
      excludeSelfLayer: "ai",
    })
    expect(pfAiPartial.factor).toBe("punctuationFingerprint")
    expect(Number.isFinite(pfAiPartial.value)).toBe(true)

    // 3) punctuationFingerprint: excludeSelfLayer="ai" 且 effAiTotal === 0（totalPunct >= aiPunctTotal）
    const pfAiZero = pool.detectPunctuationFingerprint("，，，，，，，，。。", {
      excludeSelfLayer: "ai",
    })
    expect(pfAiZero.value).toBe(0)

    // 4) punctuationFingerprint: excludeSelfLayer="human" 且 effHumanTotal > 0（同时命中存在与缺省标点键 ?? 0）
    const pfHumanPartial = pool.detectPunctuationFingerprint("推门而出！又停下，", {
      excludeSelfLayer: "human",
    })
    expect(pfHumanPartial.factor).toBe("punctuationFingerprint")
    expect(Number.isFinite(pfHumanPartial.value)).toBe(true)

    // 5) punctuationFingerprint: excludeSelfLayer="human" 且 effHumanTotal === 0（totalPunct >= humanPunctTotal）
    const pfHumanZero = pool.detectPunctuationFingerprint("！！！！？？？？", {
      excludeSelfLayer: "human",
    })
    expect(pfHumanZero.factor).toBe("punctuationFingerprint")
    expect(Number.isFinite(pfHumanZero.value)).toBe(true)

    // 6) runAllMutationTests 覆盖干净 CI 无磁盘语料时的 6 种变异与 addAI3Gram 注入分支
    const mutSummary = pool.runAllMutationTests()
    expect(mutSummary.total).toBe(6)
    expect(mutSummary.results).toHaveLength(6)
    expect(mutSummary.results.some((r) => r.mutationType === "addAI3Gram")).toBe(true)
  })
})
