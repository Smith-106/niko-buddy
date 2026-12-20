// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import { setupDomGlobals } from "@/test-helpers/component-test-utils"
import type { CraftPresetDefinition, CraftPresetJournalEntry } from "@/lib/novel/skills/craft-preset-applier"
import type { UserSkill } from "@/lib/novel/skills/skill-library"
import type { NovelConfig } from "@/stores/wiki-store"
import {
  NovelCraftPresetPanel,
  TaskSkillChipPicker,
  useProjectAvailableWritingSkills,
} from "./novel-craft-preset-panel"

const mocks = vi.hoisted(() => {
  const builtinPreset: CraftPresetDefinition = {
    id: "preset-a",
    name: "Preset A",
    genres: ["玄幻"],
    tone: "冷静",
    primaryExpert: "expert-a",
    secondaryExpert: "expert-b",
    craftSkills: ["skill-1"],
    characterSkills: [],
    suggestedSoulSkills: [],
    coreRules: [],
    avoidExperts: [],
    taskSkillNames: {
      outline: ["outline-skill"],
      writing: ["skill-1", "skill-2"],
      review: ["review-skill"],
    },
    extraPromptHint: "保持克制",
  }
  const secondPreset: CraftPresetDefinition = {
    ...builtinPreset,
    id: "preset-b",
    name: "Preset B",
    secondaryExpert: null,
  }
  return {
    builtinPreset,
    secondPreset,
    applyCraftPresetToProject: vi.fn(),
    computeMissingPresetSkills: vi.fn<() => string[]>(() => []),
    computeRuntimeSkillBudgetTokens: vi.fn((_stage: string, windowTokens?: number) =>
      windowTokens && windowTokens < 1000 ? 100 : 4000,
    ),
    loadCraftPresetJournal: vi.fn<() => Promise<{ version: 1; entries: CraftPresetJournalEntry[] }>>(async () => ({
      version: 1,
      entries: [],
    })),
    loadCustomCraftPresets: vi.fn<() => Promise<CraftPresetDefinition[]>>(async () => []),
    loadUserSkillConfig: vi.fn(async () => ({
      categories: [],
      skills: [],
      enabledSkillIds: [],
    })),
    parseCustomCraftPresetsJson: vi.fn<(raw: string) => CraftPresetDefinition[]>(),
    resolveEnabledWritingSkills: vi.fn<() => UserSkill[]>(() => []),
    rollbackLastCraftPreset: vi.fn(async () => ({ presetId: "preset-a", presetName: "Preset A" })),
    saveCustomCraftPresets: vi.fn(async () => {}),
    toast: {
      success: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
    },
  }
})

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string; count?: number; id?: string; used?: number; budget?: number; name?: string }) => {
      let text = opts?.defaultValue ?? _key
      if (opts?.count !== undefined) text = text.replace("{{count}}", String(opts.count))
      if (opts?.id !== undefined) text = text.replace("{{id}}", opts.id)
      if (opts?.used !== undefined) text = text.replace("{{used}}", String(opts.used))
      if (opts?.budget !== undefined) text = text.replace("{{budget}}", String(opts.budget))
      if (opts?.name !== undefined) text = text.replace("{{name}}", opts.name)
      return text
    },
  }),
}))

vi.mock("@/lib/novel/skills", () => ({
  BUILT_IN_CRAFT_PRESETS: [mocks.builtinPreset, mocks.secondPreset],
  applyCraftPresetToProject: mocks.applyCraftPresetToProject,
  computeMissingPresetSkills: mocks.computeMissingPresetSkills,
  computeRuntimeSkillBudgetTokens: mocks.computeRuntimeSkillBudgetTokens,
  loadCraftPresetJournal: mocks.loadCraftPresetJournal,
  loadCustomCraftPresets: mocks.loadCustomCraftPresets,
  loadUserSkillConfig: mocks.loadUserSkillConfig,
  parseCustomCraftPresetsJson: mocks.parseCustomCraftPresetsJson,
  resolveEnabledWritingSkills: mocks.resolveEnabledWritingSkills,
  rollbackLastCraftPreset: mocks.rollbackLastCraftPreset,
  saveCustomCraftPresets: mocks.saveCustomCraftPresets,
}))

vi.mock("@/lib/toast", () => ({
  toast: mocks.toast,
}))

function makeNovelConfig(overrides: Partial<NovelConfig> = {}): NovelConfig {
  return {
    contextTokenBudget: 4000,
    recentSummaryWindow: 8,
    searchTopK: 5,
    chapterTargetChars: 3000,
    autoIngestOnSave: true,
    autoExtractOnImport: true,
    reviewBeforeSave: false,
    deepPreviousChaptersAnalysis: false,
    deepChapterReview: true,
    literaryPolishAfterGate: false,
    residualCampaignEnabled: false,
    residualCampaignIncludeFreezeChapters: false,
    stageJournalEnabled: true,
    autoPlanningEnabled: true,
    reviewReasoningEffort: "high",
    reviewModel: "",
    summaryModel: "",
    extractModel: "",
    communitySummaryEnabled: true,
    communitySummaryInterval: 7,
    communitySummaryAsync: true,
    autoGenerateChapterTitle: true,
    exemplarEnabled: true,
    relatedChaptersEnabled: true,
    sceneBreakdownEnabled: false,
    conditionalRoutingEnabled: true,
    inspectorEnabled: true,
    temporalFactsEnabled: true,
    entityBoostEnabled: true,
    entityBoostWeight: 0.4,
    stateDeltaLightCheckEnabled: true,
    stateDeltaBlocksTrackA: false,
    outlineThrillSoftGateEnabled: true,
    consensusEnabled: false,
    consensusReviewModels: {},
    consensusWritingModels: [],
    consensusDebateRounds: 1,
    taskPrompts: { writing: {}, outline: {}, review: {}, summary: {}, extract: {} },
    taskSkillNames: { writing: [], outline: [], review: [], summary: [], extract: [] },
    referenceEnabled: true,
    trustFilterEnabled: false,
    dualKbRoutingEnabled: false,
    hardInjectEnabled: true,
    usefulnessRerankEnabled: false,
    dialoguePunctuationStyle: "auto",
    paragraphIndent: "none",
    quoteConvention: "double",
    ...overrides,
  }
}

function makeSkill(overrides: Partial<UserSkill> = {}): UserSkill {
  return {
    id: "sk-1",
    name: "skill-1",
    description: "节拍控制技巧",
    kind: ["style"],
    stages: ["drafting"],
    modes: ["standard"],
    content: "长句换短句，压缩水词。",
    source: "project",
    priority: 50,
    tags: ["pacing", "dialogue"],
    categoryId: "cat-1",
    ...overrides,
  }
}

describe("NovelCraftPresetPanel, TaskSkillChipPicker & useProjectAvailableWritingSkills", () => {
  beforeEach(() => {
    setupDomGlobals()
    vi.clearAllMocks()
    mocks.computeMissingPresetSkills.mockReturnValue([])
    mocks.loadCraftPresetJournal.mockResolvedValue({ version: 1, entries: [] })
    mocks.loadCustomCraftPresets.mockResolvedValue([])
    mocks.resolveEnabledWritingSkills.mockReturnValue([])
  })

  afterEach(() => {
    cleanup()
  })

  it("handles activeCraftPresetId sync, missing skills, apply/rollback success & failures, JSON import, and unmount cleanup", async () => {
    const onPresetApplied = vi.fn()
    const onRollbackApplied = vi.fn(async () => {})
    const committedEntry: CraftPresetJournalEntry = {
      txId: "tx-1",
      presetId: "preset-a",
      presetName: "Preset A",
      appliedAt: "2026-12-01T10:00:00.000Z",
      backupDir: ".niko-buddy/preset-backups/tx-1",
      status: "committed",
      files: [],
    }
    const rolledBackEntry: CraftPresetJournalEntry = {
      ...committedEntry,
      txId: "tx-2",
      status: "rolled_back",
      rolledBackAt: "2026-12-01T11:00:00.000Z",
    }

    mocks.loadCraftPresetJournal.mockResolvedValue({
      version: 1,
      entries: [rolledBackEntry, committedEntry],
    })
    mocks.loadCustomCraftPresets.mockResolvedValueOnce([
      { ...mocks.secondPreset, id: "custom-1", name: "Custom 1" },
    ])
    mocks.computeMissingPresetSkills.mockReturnValue(["missing-skill-x"])

    const available = [makeSkill()]
    const { rerender } = render(
      <NovelCraftPresetPanel
        projectPath="/proj"
        novelConfig={makeNovelConfig({ activeCraftPresetId: "preset-a" })}
        availableSkills={available}
        onPresetApplied={onPresetApplied}
        onRollbackApplied={onRollbackApplied}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId("craft-preset-history")).toBeInTheDocument()
      expect(screen.getByTestId("craft-preset-missing-skills")).toBeInTheDocument()
    })
    expect(screen.getByText("当前激活：preset-a")).toBeInTheDocument()
    expect(screen.getByText("已生效")).toBeInTheDocument()
    expect(screen.getByText("已回滚")).toBeInTheDocument()

    // Switch selected preset via select
    const select = screen.getByTestId("craft-preset-select") as HTMLSelectElement
    fireEvent.change(select, { target: { value: "preset-b" } })
    expect(select.value).toBe("preset-b")

    // Apply success then failure
    const updatedCfg = makeNovelConfig({ activeCraftPresetId: "preset-b" })
    mocks.applyCraftPresetToProject.mockResolvedValueOnce({
      txId: "tx-3",
      preset: mocks.secondPreset,
      backupDir: ".niko-buddy/preset-backups/tx-3",
      addedSkills: [],
      disabledExperts: [],
      updatedNovelConfig: updatedCfg,
    })
    fireEvent.click(screen.getByTestId("craft-preset-apply"))
    await waitFor(() => {
      expect(onPresetApplied).toHaveBeenCalledWith(updatedCfg)
      expect(mocks.toast.success).toHaveBeenCalled()
    })

    mocks.applyCraftPresetToProject.mockRejectedValueOnce(new Error("apply boom"))
    fireEvent.click(screen.getByTestId("craft-preset-apply"))
    await waitFor(() => {
      expect(mocks.toast.error).toHaveBeenCalledWith("apply boom")
    })

    // Rollback success then failure
    fireEvent.click(screen.getByTestId("craft-preset-rollback"))
    await waitFor(() => {
      expect(onRollbackApplied).toHaveBeenCalledTimes(1)
    })

    mocks.rollbackLastCraftPreset.mockRejectedValueOnce(new Error("rollback boom"))
    fireEvent.click(screen.getByTestId("craft-preset-rollback"))
    await waitFor(() => {
      expect(mocks.toast.error).toHaveBeenCalledWith("rollback boom")
    })

    // JSON file import: empty change, valid JSON with projectPath, invalid JSON
    const importBtn = screen.getByTestId("craft-preset-import")
    const input = screen.getByTestId("craft-preset-import-input") as HTMLInputElement
    const clickSpy = vi.spyOn(input, "click")
    fireEvent.click(importBtn)
    expect(clickSpy).toHaveBeenCalled()

    fireEvent.change(input, { target: { files: [] } })

    const importedPreset: CraftPresetDefinition = {
      ...mocks.secondPreset,
      id: "imported-1",
      name: "Imported 1",
    }
    mocks.parseCustomCraftPresetsJson.mockReturnValueOnce([importedPreset])
    const goodFile = new File([JSON.stringify([importedPreset])], "presets.json", { type: "application/json" })
    if (typeof goodFile.text !== "function") {
      Object.defineProperty(goodFile, "text", { value: async () => JSON.stringify([importedPreset]) })
    }
    fireEvent.change(input, { target: { files: [goodFile] } })
    await waitFor(() => {
      expect(mocks.saveCustomCraftPresets).toHaveBeenCalledWith("/proj", expect.any(Array))
      expect(mocks.toast.success).toHaveBeenCalled()
    })

    const badFile = new File(["{"], "bad.json", { type: "application/json" })
    if (typeof badFile.text !== "function") {
      Object.defineProperty(badFile, "text", { value: async () => "{" })
    }
    mocks.parseCustomCraftPresetsJson.mockImplementationOnce(() => {
      throw new Error("bad json preset")
    })
    fireEvent.change(input, { target: { files: [badFile] } })
    await waitFor(() => {
      expect(mocks.toast.error).toHaveBeenCalledWith("bad json preset")
    })

    // Rerender with updated activeCraftPresetId and without projectPath (also imports without saving to disk)
    rerender(
      <NovelCraftPresetPanel
        projectPath={undefined}
        novelConfig={makeNovelConfig({ activeCraftPresetId: "" })}
        availableSkills={undefined}
        onPresetApplied={onPresetApplied}
        onRollbackApplied={onRollbackApplied}
      />,
    )
    expect(screen.getByTestId("craft-preset-apply")).toBeDisabled()
    mocks.saveCustomCraftPresets.mockClear()
    mocks.parseCustomCraftPresetsJson.mockReturnValueOnce([importedPreset])
    fireEvent.change(input, { target: { files: [goodFile] } })
    await waitFor(() => {
      expect(mocks.toast.success).toHaveBeenCalled()
    })
    expect(mocks.saveCustomCraftPresets).not.toHaveBeenCalled()

    // Rejected journal / custom presets loaders settle cleanly, and unmount cancels pending loads
    mocks.loadCraftPresetJournal.mockRejectedValueOnce(new Error("j fail"))
    mocks.loadCustomCraftPresets.mockRejectedValueOnce(new Error("c fail"))
    const view2 = render(
      <NovelCraftPresetPanel
        projectPath="/proj-2"
        novelConfig={makeNovelConfig()}
        onPresetApplied={onPresetApplied}
        onRollbackApplied={onRollbackApplied}
      />,
    )
    await waitFor(() => {
      expect(mocks.loadCustomCraftPresets).toHaveBeenCalledWith("/proj-2")
    })
    view2.unmount()

    let resolveJournal: ((val: { version: 1; entries: CraftPresetJournalEntry[] }) => void) | undefined
    let rejectCustom: ((err: Error) => void) | undefined
    mocks.loadCraftPresetJournal.mockImplementationOnce(
      () => new Promise((res) => { resolveJournal = res }),
    )
    mocks.loadCustomCraftPresets.mockImplementationOnce(
      () => new Promise((_res, rej) => { rejectCustom = rej }),
    )
    const view3 = render(
      <NovelCraftPresetPanel
        projectPath="/proj-3"
        novelConfig={makeNovelConfig()}
        onPresetApplied={onPresetApplied}
        onRollbackApplied={onRollbackApplied}
      />,
    )
    view3.unmount()
    resolveJournal?.({ version: 1, entries: [] })
    rejectCustom?.(new Error("late err"))
  })

  it("TaskSkillChipPicker covers all taskKeys, budget overflow, search filters and chip toggle", () => {
    const onChange = vi.fn()
    const skills: UserSkill[] = [
      makeSkill({ id: "s1", name: "skill-1", description: "alpha desc", tags: ["action"], content: "正文技巧文本".repeat(30) }),
      makeSkill({ id: "s2", name: "skill-2", description: "beta desc", tags: ["romance"], content: "", contentCache: "缓存文本" }),
    ]
    const taskKeys = ["outline", "review", "summary", "extract", "writing"] as const
    const { rerender } = render(
      <TaskSkillChipPicker
        taskKey={taskKeys[0]}
        selectedNames={["skill-1", "missing-name"]}
        availableSkills={skills}
        windowTokens={500}
        onChange={onChange}
      />,
    )
    for (const key of taskKeys) {
      rerender(
        <TaskSkillChipPicker
          taskKey={key}
          selectedNames={["skill-1", "missing-name"]}
          availableSkills={skills}
          windowTokens={500}
          onChange={onChange}
        />,
      )
      expect(screen.getByTestId(`task-skill-budget-${key}`)).toHaveTextContent("（超出预算将按序截断）")
    }

    // Remove existing selected chip and add candidate chip
    fireEvent.click(screen.getByRole("button", { name: /missing-name/ }))
    expect(onChange).toHaveBeenCalledWith(["skill-1"])
    fireEvent.click(screen.getByRole("button", { name: "+ skill-2" }))
    expect(onChange).toHaveBeenCalledWith(["skill-1", "missing-name", "skill-2"])

    // Filter candidates by name, description, and tag (candidate chips use "+ name" / "✓ name" text)
    const searchInput = screen.getByPlaceholderText("搜索技能名 / 标签以点击添加...")
    fireEvent.change(searchInput, { target: { value: "romance" } })
    expect(screen.queryByRole("button", { name: /^✓ skill-1$/ })).toBeNull()
    expect(screen.getByRole("button", { name: "+ skill-2" })).toBeInTheDocument()

    fireEvent.change(searchInput, { target: { value: "alpha desc" } })
    expect(screen.getByRole("button", { name: /^✓ skill-1$/ })).toBeInTheDocument()

    // Empty availableSkills hides picker candidate box
    rerender(
      <TaskSkillChipPicker
        taskKey="writing"
        selectedNames={[]}
        availableSkills={[]}
        onChange={onChange}
      />,
    )
    expect(screen.queryByPlaceholderText("搜索技能名 / 标签以点击添加...")).toBeNull()
  })

  it("useProjectAvailableWritingSkills handles resolved skills, errors and unmount", async () => {
    const skills = [makeSkill()]
    mocks.resolveEnabledWritingSkills.mockReturnValueOnce(skills)
    const { result } = renderHook(() => useProjectAvailableWritingSkills("/proj"))
    await waitFor(() => {
      expect(result.current).toEqual(skills)
    })

    mocks.loadUserSkillConfig.mockRejectedValueOnce(new Error("cfg err"))
    const { result: errResult } = renderHook(() => useProjectAvailableWritingSkills("/proj-err"))
    await waitFor(() => {
      expect(mocks.loadUserSkillConfig).toHaveBeenCalledWith("/proj-err")
    })
    expect(errResult.current).toEqual([])

    let resolveLate: ((cfg: { categories: []; skills: []; enabledSkillIds: [] }) => void) | undefined
    mocks.loadUserSkillConfig.mockImplementationOnce(
      () => new Promise((res) => { resolveLate = res }),
    )
    const hook3 = renderHook(() => useProjectAvailableWritingSkills("/proj-late"))
    hook3.unmount()
    resolveLate?.({ categories: [], skills: [], enabledSkillIds: [] })
  })
})
