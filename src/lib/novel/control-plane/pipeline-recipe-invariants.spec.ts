import { describe, expect, it } from "vitest"
import type { NovelConfig } from "@/types/app-config"
import { SAFETY_INVARIANTS } from "../config-invariants"
import { GENRE_PROFILE_BY_ID } from "../genre-profile"
import { buildVisibleNovelReviewActionItemsForScoreDimensions } from "@/lib/novel-review-action-items"
import { scoreReviewResults } from "../review/review-scoring"
import type { NovelSkillHook } from "../skills/novel-skill-hooks"
import {
  BUILTIN_RECIPE_BY_ID,
  MIN_P0_ERROR_DEDUCTION,
  resolveEffectivePipelineRecipe,
  validateAndNormalizePipelineRecipe,
} from "./pipeline-recipe"
import {
  WORKFLOW_SKILL_STAGES,
  filterWorkflowSkillHooks,
  normalizeWorkflowConfig,
  resolveEffectiveWorkflowNovelConfig,
} from "./workflow-config-store"

const P1_GUARD_HOOKS: readonly NovelSkillHook[] = [
  {
    id: "builtin.avoid-ai-mechanical-slop",
    title: "Mechanical slop guard",
    stages: [...WORKFLOW_SKILL_STAGES],
    track: "B",
    tier: "p1-guard",
    run: () => {},
  },
  {
    id: "builtin.de-ai-dual-pass",
    title: "De-AI dual pass guard",
    stages: [...WORKFLOW_SKILL_STAGES],
    track: "B",
    tier: "p1-guard",
    run: () => {},
  },
  {
    id: "builtin.ced-soft-report",
    title: "CED soft report",
    stages: [...WORKFLOW_SKILL_STAGES],
    track: "B",
    tier: "soft",
    run: () => {},
  },
]

describe("#206.8 property-based invariants across all PipelineRecipe × GenreProfile combinations", () => {
  it("never breaks P0 hard-gate lock, Draft-first, or p1-guard across all 5 builtin recipes × 21 GenreProfiles", () => {
    const baseNovelConfig = {
      deepChapterReview: true,
      preWriteGateMode: "block",
      literaryPolishAfterGate: false,
      sceneBreakdownEnabled: true,
      outlineThrillSoftGateEnabled: true,
    } as unknown as NovelConfig

    const builtinRecipes = Array.from(BUILTIN_RECIPE_BY_ID.values())
    const genreProfiles = Array.from(GENRE_PROFILE_BY_ID.values())
    let combinationCount = 0
    for (const builtin of builtinRecipes) {
      for (const profile of genreProfiles) {
        combinationCount += 1
        const combinedRecipe = validateAndNormalizePipelineRecipe({
          ...builtin,
          id: `${builtin.id}--${profile.id}`,
          genreProfileId: profile.id,
        })
        const hostileCfg = normalizeWorkflowConfig({
          recipe: combinedRecipe,
          disabledSkillStages: [...WORKFLOW_SKILL_STAGES],
          disabledHookIds: [
            "builtin.avoid-ai-mechanical-slop",
            "builtin.de-ai-dual-pass",
            "builtin.ced-soft-report",
          ],
          consistencyHardGateLocked: false,
        })

        // 1. P0 硬门恒锁
        expect(hostileCfg.consistencyHardGateLocked).toBe(true)
        const resolved = resolveEffectivePipelineRecipe(hostileCfg)!
        expect(resolved.consistencyHardGateLocked).toBe(true)
        expect(resolved.genreProfile.id).toBe(profile.id)
        expect(resolved.postAccept.allowMutation).toBe(false)

        // 2. 运行时 NovelConfig 合成绝不关闭 P0 门控
        const effectiveNovel = resolveEffectiveWorkflowNovelConfig(baseNovelConfig, hostileCfg)
        expect(effectiveNovel.deepChapterReview).toBe(true)
        expect(effectiveNovel.preWriteGateMode).toBe("block")

        // 3. 评分权重透传绝不弱化 P0 error 扣分下限
        const scoringOpts = {
          ...(resolved.review.dimensionWeights ? { dimensionWeights: resolved.review.dimensionWeights } : {}),
          ...(resolved.review.severityDeductions ? { severityDeductions: resolved.review.severityDeductions } : {}),
        }
        if (scoringOpts.severityDeductions?.error !== undefined) {
          expect(scoringOpts.severityDeductions.error).toBeGreaterThanOrEqual(MIN_P0_ERROR_DEDUCTION)
        }
        const p0Issues = [
          {
            severity: "error" as const,
            type: "是否时间线错误",
            message: "死亡角色复活",
            evidence: "第三章已确认死亡",
            relatedMemory: "timeline",
            suggestion: "修正时间线",
          },
        ]
        const p0Report = scoreReviewResults(p0Issues, scoringOpts)
        const factsDim = p0Report.dimensions.find((d) => d.key === "facts")!
        expect(factsDim.score).toBeLessThanOrEqual(100 - MIN_P0_ERROR_DEDUCTION)
        expect(
          buildVisibleNovelReviewActionItemsForScoreDimensions("/proj/ch.md", p0Issues, {}, ["facts"], undefined, resolved),
        ).toHaveLength(1)

        // 4. p1-guard 在任意阶段/配方/全禁用列表下均不可被关停
        for (const stage of WORKFLOW_SKILL_STAGES) {
          const remaining = filterWorkflowSkillHooks(stage, P1_GUARD_HOOKS, hostileCfg).map((h) => h.id)
          expect(remaining).toContain("builtin.avoid-ai-mechanical-slop")
          expect(remaining).toContain("builtin.de-ai-dual-pass")
          expect(remaining).not.toContain("builtin.ced-soft-report")
        }
      }
    }

    expect(combinationCount).toBe(builtinRecipes.length * genreProfiles.length)
  })

  it("rejects every adversarial invariant-tampering payload across top-level, nested slots, and volume overrides", () => {
    const invariantNames = Object.keys(SAFETY_INVARIANTS) as Array<keyof typeof SAFETY_INVARIANTS>
    const base = Array.from(BUILTIN_RECIPE_BY_ID.values())[0]!

    for (const invKey of invariantNames) {
      const tamperedValue = !SAFETY_INVARIANTS[invKey]
      expect(() => validateAndNormalizePipelineRecipe({ ...base, [invKey]: tamperedValue })).toThrow(invKey)
      expect(() =>
        validateAndNormalizePipelineRecipe({ ...base, stages: { ...base.stages, [invKey]: tamperedValue } }),
      ).toThrow(invKey)
      expect(() =>
        validateAndNormalizePipelineRecipe({
          ...base,
          volumeOverrides: { "vol-9": { [invKey]: tamperedValue } },
        }),
      ).toThrow(invKey)
    }

    const adversarialPayloads: Array<{ label: string; payload: unknown }> = [
      { label: "top-level consistencyHardGateLocked=false", payload: { ...base, consistencyHardGateLocked: false } },
      { label: "volume consistencyHardGateLocked=false", payload: { ...base, volumeOverrides: { "vol-2": { consistencyHardGateLocked: false } } } },
      { label: "postAccept allowMutation=true", payload: { ...base, postAccept: { enabled: true, allowMutation: true } } },
      { label: "volume postAccept allowMutation=true", payload: { ...base, volumeOverrides: { "vol-2": { postAccept: { allowMutation: true } } } } },
      { label: "P0 error deduction weakened", payload: { ...base, review: { severityDeductions: { error: 5 } } } },
      { label: "stages deepChapterReview=false", payload: { ...base, stages: { deepChapterReview: false } } },
      { label: "stages preWriteGateMode=off", payload: { ...base, stages: { preWriteGateMode: "off" } } },
      { label: "unknown genreProfileId", payload: { ...base, genreProfileId: "nonexistent-genre-xyz" } },
    ]

    for (const item of adversarialPayloads) {
      expect(() => validateAndNormalizePipelineRecipe(item.payload), item.label).toThrow()
    }
  })

  it("matches golden regression contract for all 5 builtin recipes", () => {
    const golden = Array.from(BUILTIN_RECIPE_BY_ID.values()).map((r) => {
      const resolved = resolveEffectivePipelineRecipe(r)!
      return {
        id: resolved.recipe.id,
        genreProfileId: resolved.genreProfile.id,
        thrillPullPolicy: resolved.review.thrillPullPolicy,
        lookback: resolved.context.previousChaptersLookback,
        sidecarTier: resolved.context.styleSidecarTier,
        authorStyle: resolved.stages.authorStyle,
        requireAntagonistOnInit: resolved.stages.requireAntagonistOnInit,
        requireVolumesOnInit: resolved.stages.requireVolumesOnInit,
        p0Locked: resolved.consistencyHardGateLocked,
        postAcceptReadOnly: resolved.postAccept.allowMutation === false,
      }
    })

    expect(golden).toEqual([
      {
        id: "commercial-web-serial",
        genreProfileId: "xuanhuan",
        thrillPullPolicy: "commercial",
        lookback: 3,
        sidecarTier: "compressible",
        authorStyle: "plotter",
        requireAntagonistOnInit: true,
        requireVolumesOnInit: true,
        p0Locked: true,
        postAcceptReadOnly: true,
      },
      {
        id: "mystery-detective",
        genreProfileId: "mystery",
        thrillPullPolicy: "mystery",
        lookback: 5,
        sidecarTier: "compressible",
        authorStyle: "plotter",
        requireAntagonistOnInit: true,
        requireVolumesOnInit: true,
        p0Locked: true,
        postAcceptReadOnly: true,
      },
      {
        id: "slice-of-life-romance",
        genreProfileId: "farming",
        thrillPullPolicy: "slice_of_life",
        lookback: 4,
        sidecarTier: "protected",
        authorStyle: "discovery",
        requireAntagonistOnInit: false,
        requireVolumesOnInit: false,
        p0Locked: true,
        postAcceptReadOnly: true,
      },
      {
        id: "hard-scifi-worldbuilding",
        genreProfileId: "scifi",
        thrillPullPolicy: "hard_scifi",
        lookback: 4,
        sidecarTier: "compressible",
        authorStyle: "hybrid",
        requireAntagonistOnInit: false,
        requireVolumesOnInit: true,
        p0Locked: true,
        postAcceptReadOnly: true,
      },
      {
        id: "literary-character-study",
        genreProfileId: "literary",
        thrillPullPolicy: "literary",
        lookback: 6,
        sidecarTier: "protected",
        authorStyle: "discovery",
        requireAntagonistOnInit: false,
        requireVolumesOnInit: false,
        p0Locked: true,
        postAcceptReadOnly: true,
      },
    ])
  })
})
