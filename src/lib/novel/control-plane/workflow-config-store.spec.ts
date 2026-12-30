/**
 * workflow-config-store.spec.ts — .novel/workflow-config.json 持久化与策略合成全覆盖单测。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { NovelConfig } from "@/stores/wiki-store-config"
import type { NovelSkillHook } from "../skills/novel-skill-hooks"
import {
  BUILTIN_WORKFLOW_HOOK_TIERS,
  WORKFLOW_CONFIG_VERSION,
  WORKFLOW_SKILL_STAGES,
  createDefaultWorkflowConfig,
  filterWorkflowSkillHooks,
  isP1GuardWorkflowHook,
  loadWorkflowConfig,
  normalizeWorkflowConfig,
  resetWorkflowConfig,
  resolveEffectiveWorkflowNovelConfig,
  saveWorkflowConfig,
  type WorkflowConfig,
} from "./workflow-config-store"

const diskFiles = vi.hoisted(() => new Map<string, string>())
const readFileMock = vi.hoisted(() =>
  vi.fn(async (filePath: string) => {
    const val = diskFiles.get(filePath)
    if (val === undefined) {
      throw new Error(`ENOENT: no such file ${filePath}`)
    }
    return val
  }),
)
const writeFileAtomicMock = vi.hoisted(() =>
  vi.fn(async (filePath: string, content: string) => {
    diskFiles.set(filePath, content)
  }),
)
const createDirectoryMock = vi.hoisted(() => vi.fn(async () => {}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: createDirectoryMock,
    readFile: readFileMock,
    writeFileAtomic: writeFileAtomicMock,
  }
})

beforeEach(() => {
  diskFiles.clear()
  readFileMock.mockClear()
  readFileMock.mockImplementation(async (filePath: string) => {
    const val = diskFiles.get(filePath)
    if (val === undefined) {
      throw new Error(`ENOENT: no such file ${filePath}`)
    }
    return val
  })
  writeFileAtomicMock.mockClear()
  createDirectoryMock.mockClear()
})

describe("workflow-config-store defaults & normalization", () => {
  it("creates deterministic default config with P0 consistency locked", () => {
    const def = createDefaultWorkflowConfig()
    expect(def).toEqual({
      version: WORKFLOW_CONFIG_VERSION,
      updatedAt: "",
      workflowModeOverride: null,
      stageSettings: {},
      disabledSkillStages: [],
      disabledHookIds: [],
      templateOverrides: {},
      consistencyHardGateLocked: true,
    })
  })

  it("normalizes non-objects, strips unknown stage settings, deduplicates lists, and forces P0 lock", () => {
    expect(normalizeWorkflowConfig(null)).toEqual(createDefaultWorkflowConfig())
    expect(normalizeWorkflowConfig(["invalid"])).toEqual(createDefaultWorkflowConfig())

    const normalized = normalizeWorkflowConfig({
      version: 99,
      updatedAt: " 2026-12-01T00:00:00.000Z ",
      workflowModeOverride: "invalid-mode",
      stageSettings: {
        consensusEnabled: true,
        literaryPolishAfterGate: "bad-type",
        deepChapterReview: false,
        preWriteGateMode: "off",
      },
      disabledSkillStages: [
        "pre_write_prompt",
        "pre_write_prompt",
        "fake_stage",
        123,
        "post_draft_light_check",
      ],
      disabledHookIds: [" h1 ", "", 42, "h1", "h2"],
      templateOverrides: {
        chapterExtraInstructions: "  章纲附加约束  ",
        volumeExtraInstructions: "   ",
        customChapterSections: [" 新增A ", "新增A", ""],
        customVolumeSections: [123, " 卷字段 "],
      },
      consistencyHardGateLocked: false,
    })

    expect(normalized).toEqual({
      version: WORKFLOW_CONFIG_VERSION,
      updatedAt: "2026-12-01T00:00:00.000Z",
      workflowModeOverride: null,
      stageSettings: {},
      disabledSkillStages: ["pre_write_prompt", "post_draft_light_check"],
      disabledHookIds: ["h1", "h2"],
      templateOverrides: {
        chapterExtraInstructions: "章纲附加约束",
        customChapterSections: ["新增A"],
        customVolumeSections: ["卷字段"],
      },
      consistencyHardGateLocked: true,
    })
  })

  it("handles non-object nested stageSettings/templateOverrides and invalid arrays", () => {
    const normalized = normalizeWorkflowConfig({
      updatedAt: 123,
      workflowModeOverride: "strict",
      stageSettings: "bad",
      disabledSkillStages: "bad",
      disabledHookIds: "bad",
      templateOverrides: ["bad"],
      consistencyHardGateLocked: false,
    })
    expect(normalized).toEqual({
      version: 1,
      updatedAt: "",
      workflowModeOverride: "strict",
      stageSettings: {},
      disabledSkillStages: [],
      disabledHookIds: [],
      templateOverrides: {},
      consistencyHardGateLocked: true,
    })

    const withPolishFalse = normalizeWorkflowConfig({
      stageSettings: { literaryPolishAfterGate: false },
      templateOverrides: { volumeExtraInstructions: "卷纲补充" },
    })
    expect(withPolishFalse.stageSettings).toEqual({ literaryPolishAfterGate: false })
    expect(withPolishFalse.templateOverrides).toEqual({ volumeExtraInstructions: "卷纲补充" })
  })
})

describe("workflow-config-store load / save / reset persistence", () => {
  it("fail-open returns default when projectPath is empty, file missing, corrupt, or read throws", async () => {
    expect(await loadWorkflowConfig("   ")).toEqual(createDefaultWorkflowConfig())
    expect(readFileMock).not.toHaveBeenCalled()

    expect(await loadWorkflowConfig("D:/proj")).toEqual(createDefaultWorkflowConfig())

    diskFiles.set("D:/proj/.novel/workflow-config.json", "{not-json")
    expect(await loadWorkflowConfig("D:/proj")).toEqual(createDefaultWorkflowConfig())

    readFileMock.mockRejectedValueOnce(new Error("EACCES permission denied"))
    expect(await loadWorkflowConfig("D:/proj")).toEqual(createDefaultWorkflowConfig())
  })

  it("forces consistencyHardGateLocked=true even if stored JSON was tampered to false", async () => {
    diskFiles.set(
      "D:/proj/.novel/workflow-config.json",
      JSON.stringify({
        version: 1,
        updatedAt: "2026-12-01T01:00:00.000Z",
        workflowModeOverride: "fast",
        stageSettings: { consensusEnabled: false, literaryPolishAfterGate: false },
        disabledSkillStages: ["pre_outline_soft_gate"],
        disabledHookIds: ["builtin.ced-soft-report"],
        templateOverrides: { chapterExtraInstructions: "保留悬念" },
        consistencyHardGateLocked: false,
      }),
    )

    const loaded = await loadWorkflowConfig("D:/proj")
    expect(loaded.consistencyHardGateLocked).toBe(true)
    expect(loaded.workflowModeOverride).toBe("fast")
    expect(loaded.disabledSkillStages).toEqual(["pre_outline_soft_gate"])
  })

  it("saves atomically to .novel/workflow-config.json and resets cleanly", async () => {
    await expect(saveWorkflowConfig("   ", {})).rejects.toThrow("缺少项目路径")

    const saved = await saveWorkflowConfig(
      "D:/proj",
      {
        workflowModeOverride: "strict",
        stageSettings: { literaryPolishAfterGate: true },
        disabledSkillStages: [...WORKFLOW_SKILL_STAGES],
        disabledHookIds: ["builtin.de-ai-dual-pass"],
        templateOverrides: {
          chapterExtraInstructions: "章尾留钩",
          customChapterSections: ["冲突卡点"],
        },
        consistencyHardGateLocked: false,
      },
      { now: () => "2026-12-01T09:00:00.000Z" },
    )

    expect(saved.consistencyHardGateLocked).toBe(true)
    expect(saved.updatedAt).toBe("2026-12-01T09:00:00.000Z")
    expect(writeFileAtomicMock).toHaveBeenCalledTimes(1)
    expect(writeFileAtomicMock.mock.calls[0]?.[0]).toBe("D:/proj/.novel/workflow-config.json")

    const savedDefaultClock = await saveWorkflowConfig("D:/proj", { workflowModeOverride: "fast" })
    expect(savedDefaultClock.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    const reset = await resetWorkflowConfig("D:/proj", { now: () => "2026-12-01T10:00:00.000Z" })
    expect(reset).toEqual({
      ...createDefaultWorkflowConfig(),
      updatedAt: "2026-12-01T10:00:00.000Z",
    })
    expect((await loadWorkflowConfig("D:/proj")).workflowModeOverride).toBeNull()
  })
})

describe("resolveEffectiveWorkflowNovelConfig & filterWorkflowSkillHooks", () => {
  it("preserves exact object reference when no overrides or explicit fast/strict mode apply", () => {
    const base = {
      literaryPolishAfterGate: true,
      deepChapterReview: true,
    } as unknown as NovelConfig

    expect(resolveEffectiveWorkflowNovelConfig(base, null)).toBe(base)
    expect(resolveEffectiveWorkflowNovelConfig(base, createDefaultWorkflowConfig(), "standard")).toBe(base)
  })

  it("applies workflowConfig mode & stage overrides first, then honors explicit mode, without closing P0 consistency", () => {
    const base = {
      literaryPolishAfterGate: false,
      deepChapterReview: true,
      preWriteGateMode: "block",
    } as unknown as NovelConfig

    const cfg: WorkflowConfig = {
      version: 1,
      updatedAt: "2026-12-01T00:00:00.000Z",
      workflowModeOverride: "strict",
      stageSettings: {},
      disabledSkillStages: [],
      disabledHookIds: [],
      templateOverrides: {},
      consistencyHardGateLocked: true,
    }

    const fromCfg = resolveEffectiveWorkflowNovelConfig(base, cfg)
    expect(fromCfg).toMatchObject({
      literaryPolishAfterGate: true,
      deepChapterReview: true,
      preWriteGateMode: "block",
    })

    const explicitStrict = resolveEffectiveWorkflowNovelConfig(base, cfg, "strict")
    expect(explicitStrict).toMatchObject({
      literaryPolishAfterGate: true,
      deepChapterReview: true,
      preWriteGateMode: "block",
    })

    const explicitFast = resolveEffectiveWorkflowNovelConfig(base, cfg, "fast")
    expect(explicitFast).toMatchObject({
      literaryPolishAfterGate: false,
      deepChapterReview: true,
      preWriteGateMode: "block",
    })

    const tampered = {
      ...cfg,
      consistencyHardGateLocked: false,
      stageSettings: {
        literaryPolishAfterGate: false,
        deepChapterReview: false,
        preWriteGateMode: "off",
      },
    } as unknown as WorkflowConfig
    const safeResult = resolveEffectiveWorkflowNovelConfig(base, tampered)
    expect(safeResult.deepChapterReview).toBe(true)
    expect(safeResult.preWriteGateMode).toBe("block")
    expect(safeResult.literaryPolishAfterGate).toBe(false)
  })

  it("filters hooks by disabledSkillStages and disabledHookIds cleanly", () => {
    const hooks: NovelSkillHook[] = [
      { id: "h1", title: "H1", stages: ["pre_write_prompt"], track: "B", run: () => {} },
      { id: "h2", title: "H2", stages: ["pre_write_prompt"], track: "B", run: () => {} },
    ]

    expect(filterWorkflowSkillHooks("pre_write_prompt", hooks, null)).toEqual(hooks)
    expect(filterWorkflowSkillHooks("pre_write_prompt", hooks, createDefaultWorkflowConfig())).toEqual(hooks)

    const disabledStageCfg: WorkflowConfig = {
      ...createDefaultWorkflowConfig(),
      disabledSkillStages: ["pre_write_prompt"],
    }
    expect(filterWorkflowSkillHooks("pre_write_prompt", hooks, disabledStageCfg)).toEqual([])

    const disabledHookCfg: WorkflowConfig = {
      ...createDefaultWorkflowConfig(),
      disabledHookIds: ["h1"],
    }
    expect(filterWorkflowSkillHooks("pre_write_prompt", hooks, disabledHookCfg).map((h) => h.id)).toEqual(["h2"])
  })

  it("#206.1: fails loud on explicit SAFETY_INVARIANTS overrides across normalize / load / save", async () => {
    expect(() =>
      normalizeWorkflowConfig({ p0_consistency_hard_gate_locked: false }),
    ).toThrow(/p0_consistency_hard_gate_locked/)
    expect(() =>
      normalizeWorkflowConfig({ draft_first_required: false }),
    ).toThrow(/draft_first_required/)
    expect(() =>
      normalizeWorkflowConfig({ stageSettings: { fold_atomic_fsync: false } }),
    ).toThrow(/fold_atomic_fsync/)

    await expect(
      saveWorkflowConfig("D:/proj", {
        workflowModeOverride: "fast",
        draft_first_required: false,
      } as unknown as WorkflowConfig),
    ).rejects.toThrow(/draft_first_required/)
    expect(writeFileAtomicMock).not.toHaveBeenCalled()

    diskFiles.set(
      "D:/proj/.novel/workflow-config.json",
      JSON.stringify({
        version: 1,
        p0_consistency_hard_gate_locked: false,
      }),
    )
    await expect(loadWorkflowConfig("D:/proj")).rejects.toThrow(/p0_consistency_hard_gate_locked/)
  })

  it("#206.2: distinguishes p1-guard vs soft hooks and prevents disabling p1-guard via disabledHookIds or disabledSkillStages", () => {
    expect(Object.isFrozen(BUILTIN_WORKFLOW_HOOK_TIERS)).toBe(true)
    expect(BUILTIN_WORKFLOW_HOOK_TIERS["builtin.avoid-ai-mechanical-slop"]).toBe("p1-guard")
    expect(BUILTIN_WORKFLOW_HOOK_TIERS["builtin.de-ai-dual-pass"]).toBe("p1-guard")
    expect(BUILTIN_WORKFLOW_HOOK_TIERS["builtin.gold-scale-readiness"]).toBe("soft")
    expect(BUILTIN_WORKFLOW_HOOK_TIERS["builtin.ced-soft-report"]).toBe("soft")
    expect(BUILTIN_WORKFLOW_HOOK_TIERS["builtin.statistical-ai-signature"]).toBe("soft")
    expect(isP1GuardWorkflowHook("builtin.avoid-ai-mechanical-slop")).toBe(true)
    expect(isP1GuardWorkflowHook("builtin.ced-soft-report")).toBe(false)

    // normalizeWorkflowConfig strips p1-guard hook IDs from disabledHookIds while keeping soft IDs
    const normalized = normalizeWorkflowConfig({
      disabledHookIds: [
        "builtin.avoid-ai-mechanical-slop",
        "builtin.de-ai-dual-pass",
        "builtin.ced-soft-report",
      ],
    })
    expect(normalized.disabledHookIds).toEqual(["builtin.ced-soft-report"])

    const hooks: NovelSkillHook[] = [
      { id: "builtin.avoid-ai-mechanical-slop", title: "slop", stages: ["pre_six_dim_review"], track: "B", tier: "p1-guard", run: () => {} },
      { id: "builtin.de-ai-dual-pass", title: "dual", stages: ["pre_six_dim_review"], track: "B", tier: "p1-guard", run: () => {} },
      { id: "builtin.ced-soft-report", title: "ced", stages: ["pre_six_dim_review"], track: "B", tier: "soft", run: () => {} },
      { id: "custom.p1", title: "custom p1", stages: ["pre_six_dim_review"], track: "B", tier: "p1-guard", run: () => {} },
    ]
    const disabledAllCfg: WorkflowConfig = {
      ...createDefaultWorkflowConfig(),
      disabledSkillStages: ["pre_six_dim_review"],
      disabledHookIds: [
        "builtin.avoid-ai-mechanical-slop",
        "builtin.de-ai-dual-pass",
        "builtin.ced-soft-report",
        "custom.p1",
      ],
    }
    expect(
      filterWorkflowSkillHooks("pre_six_dim_review", hooks, disabledAllCfg).map((h) => h.id),
    ).toEqual([
      "builtin.avoid-ai-mechanical-slop",
      "builtin.de-ai-dual-pass",
      "custom.p1",
    ])
  })
})
