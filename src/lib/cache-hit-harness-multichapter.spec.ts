import { describe, expect, it } from "vitest"
import { runSingleChapter14RequestHarness } from "@/test-helpers/cache-hit-harness"
import {
  CACHE_HIT_TARGET_MULTI_CHAPTER_STEADY_PCT,
  runMultiChapterCacheHarness,
} from "@/test-helpers/cache-hit-harness-multichapter"

describe("cache-hit-harness-multichapter（多章 × TTL × 模型与成本加权）", () => {
  it("确定性、口径对齐单章 14 请求、跨章 1h 稳态 ≥ 回归线、主控 1h 优于 5m、跨模型拆分下降 ≥ 5pp", () => {
    const single = runSingleChapter14RequestHarness()
    const ch1Aligned = runMultiChapterCacheHarness({
      chapters: 1,
      mainControlTtl: "1h",
      poolBTtl: "1h",
    })
    const ch1AlignedRepeat = runMultiChapterCacheHarness({
      chapters: 1,
      mainControlTtl: "1h",
      poolBTtl: "1h",
    })

    // 1. 确定性
    expect(ch1Aligned).toEqual(ch1AlignedRepeat)

    // 2. 单章口径对齐（差值 < 0.1pp）
    expect(Math.abs(ch1Aligned.perChapter[0]!.hitRatePct - single.hitRatePct)).toBeLessThan(0.1)

    // 3. 3 章全量对比矩阵
    const baseline5m5m = runMultiChapterCacheHarness({ chapters: 3, mainControlTtl: "5m", poolBTtl: "5m" })
    const mc1hPool5m = runMultiChapterCacheHarness({ chapters: 3, mainControlTtl: "1h", poolBTtl: "5m" })
    const all1h1h = runMultiChapterCacheHarness({ chapters: 3, mainControlTtl: "1h", poolBTtl: "1h" })
    const ch1SplitReview = runMultiChapterCacheHarness({
      chapters: 1,
      mainControlTtl: "1h",
      poolBTtl: "1h",
      reviewModelDiffers: true,
    })
    const splitReviewModel = runMultiChapterCacheHarness({
      chapters: 3,
      mainControlTtl: "1h",
      poolBTtl: "1h",
      reviewModelDiffers: true,
    })

    console.info(
      [
        `[MULTI-CH] single14=${single.hitRatePct.toFixed(2)}% ch1Aligned=${ch1Aligned.perChapter[0]!.hitRatePct.toFixed(2)}% ch1SplitReview=${ch1SplitReview.hitRatePct.toFixed(2)}%`,
        `[MULTI-CH] 5m/5m hit=${baseline5m5m.hitRatePct.toFixed(2)}% steady=${baseline5m5m.steadyStateHitRatePct.toFixed(2)}% mc=${baseline5m5m.perRole.main_control.hitRatePct.toFixed(2)}% cost=${baseline5m5m.costRatioPct.toFixed(2)}% steadyCost=${baseline5m5m.steadyStateCostRatioPct.toFixed(2)}%`,
        `[MULTI-CH] 1h/5m hit=${mc1hPool5m.hitRatePct.toFixed(2)}% steady=${mc1hPool5m.steadyStateHitRatePct.toFixed(2)}% mc=${mc1hPool5m.perRole.main_control.hitRatePct.toFixed(2)}% cost=${mc1hPool5m.costRatioPct.toFixed(2)}% steadyCost=${mc1hPool5m.steadyStateCostRatioPct.toFixed(2)}%`,
        `[MULTI-CH] 1h/1h hit=${all1h1h.hitRatePct.toFixed(2)}% steady=${all1h1h.steadyStateHitRatePct.toFixed(2)}% mc=${all1h1h.perRole.main_control.hitRatePct.toFixed(2)}% cost=${all1h1h.costRatioPct.toFixed(2)}% steadyCost=${all1h1h.steadyStateCostRatioPct.toFixed(2)}%`,
        `[MULTI-CH] 1h/1h+splitReview(3ch) hit=${splitReviewModel.hitRatePct.toFixed(2)}% steady=${splitReviewModel.steadyStateHitRatePct.toFixed(2)}% cost=${splitReviewModel.costRatioPct.toFixed(2)}% steadyCost=${splitReviewModel.steadyStateCostRatioPct.toFixed(2)}%`,
      ].join("\n"),
    )

    // 4. 跨章 1h/1h 稳态 ≥ 85% 且达回归线（87.5%）
    expect(all1h1h.steadyStateHitRatePct).toBeGreaterThanOrEqual(85)
    expect(all1h1h.steadyStateHitRatePct).toBeGreaterThanOrEqual(CACHE_HIT_TARGET_MULTI_CHAPTER_STEADY_PCT)

    // 5. 默认 6 分钟写手耗时下，主控 1h 的 main_control 命中率严格高于 5m 且整体成本比更低
    expect(mc1hPool5m.perRole.main_control.hitRatePct).toBeGreaterThan(
      baseline5m5m.perRole.main_control.hitRatePct,
    )
    expect(mc1hPool5m.costRatioPct).toBeLessThan(baseline5m5m.costRatioPct)

    // 6. 审稿使用独立模型：单章因无法复用写手 18k 正典命中率直降 ≥ 5pp；3 章 1h 下因审稿池跨章自复用摊薄为 ~2.5pp，但总成本比显著上升
    expect(ch1Aligned.hitRatePct - ch1SplitReview.hitRatePct).toBeGreaterThanOrEqual(5)
    expect(all1h1h.hitRatePct - splitReviewModel.hitRatePct).toBeGreaterThan(2)
    expect(splitReviewModel.costRatioPct).toBeGreaterThan(all1h1h.costRatioPct)
  })
})
