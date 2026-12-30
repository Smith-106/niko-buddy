import { describe, expect, it, vi } from "vitest"
import type { NovelConfig } from "@/types/app-config"
import { GENRE_PROFILE_BY_ID } from "../genre-profile"
import {
  BUILTIN_RECIPES,
  MIN_P0_ERROR_DEDUCTION,
  PIPELINE_RECIPE_SCHEMA_VERSION,
  assertPipelineRecipeInvariants,
  clampPreviousChaptersLookback,
  getBuiltinPipelineRecipe,
  resolveEffectivePipelineRecipe,
  validateAndNormalizePipelineRecipe,
} from "./pipeline-recipe"
import {
  WORKFLOW_SKILL_STAGES,
  createDefaultWorkflowConfig,
  normalizeWorkflowConfig,
  resolveEffectiveWorkflowNovelConfig,
  type WorkflowConfig,
} from "./workflow-config-store"
import { runPostAcceptReadOnlyHooks } from "../chapter/post-accept-readonly-hook"

describe("pipeline-recipe schema, 5 builtin recipes & volume overrides", () => {
  it("provides 5 builtin recipes bound to registered GenreProfiles with locked P0", () => {
    expect(BUILTIN_RECIPES).toHaveLength(5)
    expect(BUILTIN_RECIPES.map((r) => r.id)).toEqual([
      "commercial-web-serial",
      "mystery-detective",
      "slice-of-life-romance",
      "hard-scifi-worldbuilding",
      "literary-character-study",
    ])
    for (const recipe of BUILTIN_RECIPES) {
      expect(recipe.schemaVersion).toBe(PIPELINE_RECIPE_SCHEMA_VERSION)
      expect(recipe.consistencyHardGateLocked).toBe(true)
      expect(GENRE_PROFILE_BY_ID.has(recipe.genreProfileId)).toBe(true)
      expect(recipe.postAccept?.allowMutation).toBe(false)
      const resolved = resolveEffectivePipelineRecipe(recipe)
      expect(resolved?.genreProfile.id).toBe(recipe.genreProfileId)
      expect(resolved?.consistencyHardGateLocked).toBe(true)
    }

    expect(getBuiltinPipelineRecipe("mystery-detective")?.genreProfileId).toBe("mystery")
    expect(getBuiltinPipelineRecipe("严肃文学")?.id).toBe("literary-character-study")
    expect(getBuiltinPipelineRecipe("硬科幻")?.id).toBe("hard-scifi-worldbuilding")
    expect(getBuiltinPipelineRecipe("")).toBeUndefined()
  })

  it("supports per-volume overrides from both recipe.volumeOverrides and workflowConfig.volumeOverrides", () => {
    const base = getBuiltinPipelineRecipe("commercial-web-serial")!
    const cfg: WorkflowConfig = normalizeWorkflowConfig({
      recipe: {
        ...base,
        volumeOverrides: {
          "vol-2": {
            genreProfileId: "mystery",
            review: { thrillPullPolicy: "mystery", dimensionWeights: { facts: 0.4 } },
            context: { previousChaptersLookback: 6, sourceWeights: { graph: 1.4 } },
            stages: { outlineThrillSoftGateEnabled: false },
          },
        },
      },
      volumeOverrides: {
        "2": {
          context: { styleSidecarTier: "protected", sourceWeights: { canon: 1.5 } },
          stages: { literaryPolishAfterGate: true },
        },
      },
    })

    const vol1 = resolveEffectivePipelineRecipe(cfg, "vol-1")!
    expect(vol1.genreProfile.id).toBe("xuanhuan")
    expect(vol1.review.thrillPullPolicy).toBe("commercial")
    expect(vol1.context.previousChaptersLookback).toBe(3)
    expect(vol1.context.styleSidecarTier).toBe("compressible")

    const vol2 = resolveEffectivePipelineRecipe(cfg, 2)!
    expect(vol2.genreProfile.id).toBe("mystery")
    expect(vol2.review.thrillPullPolicy).toBe("mystery")
    expect(vol2.review.dimensionWeights?.facts).toBe(0.4)
    expect(vol2.context.previousChaptersLookback).toBe(6)
    expect(vol2.context.styleSidecarTier).toBe("protected")
    expect(vol2.context.sourceWeights?.graph).toBe(1.4)
    expect(vol2.context.sourceWeights?.canon).toBe(1.5)
    expect(vol2.stages.outlineThrillSoftGateEnabled).toBe(false)
    expect(vol2.stages.literaryPolishAfterGate).toBe(true)
    expect(vol2.consistencyHardGateLocked).toBe(true)
  })

  it("fails loud when consistencyHardGateLocked=false, invariants are overridden, or postAccept mutates", () => {
    const base = getBuiltinPipelineRecipe("mystery-detective")!

    expect(() =>
      validateAndNormalizePipelineRecipe({ ...base, consistencyHardGateLocked: false }),
    ).toThrow(/consistencyHardGateLocked/)

    expect(() =>
      normalizeWorkflowConfig({
        recipe: { ...base, consistencyHardGateLocked: false },
      }),
    ).toThrow(/consistencyHardGateLocked/)

    expect(() =>
      validateAndNormalizePipelineRecipe({
        ...base,
        volumeOverrides: { "vol-3": { consistencyHardGateLocked: false } },
      }),
    ).toThrow(/consistencyHardGateLocked/)

    expect(() =>
      assertPipelineRecipeInvariants({ ...base, p0_consistency_hard_gate_locked: false }),
    ).toThrow(/p0_consistency_hard_gate_locked/)

    expect(() =>
      assertPipelineRecipeInvariants({ ...base, draft_first_required: false }),
    ).toThrow(/draft_first_required/)

    expect(() =>
      validateAndNormalizePipelineRecipe({
        ...base,
        postAccept: { enabled: true, allowMutation: true },
      }),
    ).toThrow(/read-only/i)

    expect(() =>
      validateAndNormalizePipelineRecipe({
        ...base,
        review: { severityDeductions: { error: MIN_P0_ERROR_DEDUCTION - 1 } },
      }),
    ).toThrow(/error deduction/i)

    expect(() =>
      validateAndNormalizePipelineRecipe({
        ...base,
        stages: { deepChapterReview: false },
      }),
    ).toThrow(/protected gate/i)
  })

  it("clamps previousChaptersLookback to [1, 8] and applies safe Slot 3 switches via resolveEffectiveWorkflowNovelConfig", () => {
    expect(clampPreviousChaptersLookback(undefined)).toBe(3)
    expect(clampPreviousChaptersLookback(0)).toBe(1)
    expect(clampPreviousChaptersLookback(99)).toBe(8)
    expect(clampPreviousChaptersLookback(5.4)).toBe(5)

    const baseNovelConfig = {
      deepChapterReview: true,
      preWriteGateMode: "block",
      literaryPolishAfterGate: false,
      sceneBreakdownEnabled: true,
      outlineThrillSoftGateEnabled: true,
      deepPreviousChaptersAnalysis: false,
    } as unknown as NovelConfig

    const cfg: WorkflowConfig = normalizeWorkflowConfig({
      recipe: getBuiltinPipelineRecipe("literary-character-study"),
    })
    const effective = resolveEffectiveWorkflowNovelConfig(baseNovelConfig, cfg)
    expect(effective.literaryPolishAfterGate).toBe(true)
    expect(effective.sceneBreakdownEnabled).toBe(false)
    expect(effective.outlineThrillSoftGateEnabled).toBe(false)
    expect(effective.deepPreviousChaptersAnalysis).toBe(true)
    // P0 受保护字段绝不被关闭
    expect(effective.deepChapterReview).toBe(true)
    expect(effective.preWriteGateMode).toBe("block")
  })

  it("registers post_accept_ingest as 6th stage and degrades throwing hooks to warnings without throwing", async () => {
    expect(WORKFLOW_SKILL_STAGES).toContain("post_accept_ingest")
    const observed: string[] = []
    const res = await runPostAcceptReadOnlyHooks({
      projectPath: "D:/proj-readonly",
      formalChapterPath: "D:/proj-readonly/chapters/ch-001.md",
      chapterNumber: 1,
      ingestStatus: "ok",
      workflowConfig: createDefaultWorkflowConfig(),
      extraHooks: [
        {
          id: "ro.ok",
          title: "Read-only observer",
          stages: ["post_accept_ingest"],
          track: "B",
          tier: "soft",
          run: (ctx) => {
            observed.push(`${ctx.stage}:${ctx.chapterNumber}`)
            ctx.bag.notes.push("readonly-diagnostic-ok")
          },
        },
        {
          id: "ro.boom",
          title: "Exploding observer",
          stages: ["post_accept_ingest"],
          track: "B",
          tier: "soft",
          run: () => {
            throw new Error("simulated readonly hook crash")
          },
        },
      ],
    })

    expect(res.stage).toBe("post_accept_ingest")
    expect(res.readOnly).toBe(true)
    expect(res.executed).toBe(true)
    expect(observed).toEqual(["post_accept_ingest:1"])
    expect(res.notes).toContain("readonly-diagnostic-ok")
    expect(res.warnings.some((w) => w.includes("simulated readonly hook crash"))).toBe(true)

    const disabledSpy = vi.fn()
    const skipped = await runPostAcceptReadOnlyHooks({
      projectPath: "D:/proj-readonly",
      formalChapterPath: "D:/proj-readonly/chapters/ch-001.md",
      ingestStatus: "ok",
      workflowConfig: normalizeWorkflowConfig({
        recipe: {
          ...getBuiltinPipelineRecipe("commercial-web-serial")!,
          postAccept: { enabled: false, allowMutation: false },
        },
      }),
      extraHooks: [
        {
          id: "ro.skipped",
          title: "Skipped observer",
          stages: ["post_accept_ingest"],
          track: "B",
          run: disabledSpy,
        },
      ],
    })
    expect(skipped.executed).toBe(false)
    expect(skipped.skippedReason).toBe("disabled_by_recipe")
    expect(disabledSpy).not.toHaveBeenCalled()
  })
})
