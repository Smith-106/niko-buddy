import { beforeEach, describe, expect, it, vi } from "vitest"

const mem: Record<string, string> = {}
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (key: string) => mem[key] ?? null,
    setItem: (key: string, val: string) => {
      mem[key] = String(val)
    },
    removeItem: (key: string) => {
      delete mem[key]
    },
    clear: () => {
      for (const k of Object.keys(mem)) delete mem[k]
    },
  },
  writable: true,
  configurable: true,
})

const privacyMocks = vi.hoisted(() => ({
  syncAirGapModeToRust: vi.fn(async (_enabled: boolean) => {}),
}))

vi.mock("@/lib/privacy-consent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/privacy-consent")>()
  return {
    ...actual,
    syncAirGapModeToRust: privacyMocks.syncAirGapModeToRust,
  }
})

import { resetConfirmDialogForTests, setConfirmDialogHandler } from "@/lib/confirm-dialog"
import { useWikiStore } from "./wiki-store"
import { DEFAULT_NOVEL_CONFIG, DEFAULT_RERANK_CONFIG, TASK_PROMPT_KEYS } from "./wiki-store"

function state() {
  return useWikiStore.getState()
}

function reset(keys: Record<string, unknown>) {
  useWikiStore.setState(keys)
}

beforeEach(() => {
  for (const k of Object.keys(mem)) delete mem[k]
  privacyMocks.syncAirGapModeToRust.mockClear()
  resetConfirmDialogForTests()
  vi.unstubAllGlobals()
  reset({
    activeView: "wiki",
    skillLibraryDraftDirty: false,
    writingSkillLibraryDraftDirty: false,
    selectedSkillLibrarySkillId: null,
    selectedWritingSkillLibrarySkillId: null,
    focusMode: false,
    bindingVersion: 0,
    selectedReviewDimension: null,
    mcpConfig: null,
    selectedReviewFilePath: "",
    reviewRun: null,
    reviewRunAbortController: null,
    offlineMode: false,
    dataVersion: 0,
    chapterCreateNonce: 0,
  })
})

describe("模块导出（C4 原冒烟项收敛为真断言）", () => {
  it("默认配置与提示词键表结构完整", () => {
    expect(DEFAULT_RERANK_CONFIG.enabled).toBeDefined()
    expect(DEFAULT_NOVEL_CONFIG.chapterTargetChars).toBeGreaterThan(0)
    expect(TASK_PROMPT_KEYS.length).toBeGreaterThan(0)
  })
})

describe("setFocusMode", () => {
  it("开/关同步写 localStorage 并更新 state", () => {
    state().setFocusMode(true)
    expect(state().focusMode).toBe(true)
    expect(mem["niko-buddy-focus-mode"]).toBe("1")
    state().setFocusMode(false)
    expect(state().focusMode).toBe(false)
    expect(mem["niko-buddy-focus-mode"]).toBe("0")
  })
})

describe("setActiveView 草稿守卫", () => {
  function denyDiscard() {
    setConfirmDialogHandler(() => false)
  }

  it("skillLibrary 有未存草稿且用户取消 → 停留原视图", async () => {
    reset({ activeView: "skillLibrary", skillLibraryDraftDirty: true })
    denyDiscard()
    state().setActiveView("wiki")
    await Promise.resolve()
    await Promise.resolve()
    expect(state().activeView).toBe("skillLibrary")
    expect(state().skillLibraryDraftDirty).toBe(true)
  })

  it("skillLibrary 有未存草稿且用户确认 → 切换并清 dirty", async () => {
    reset({ activeView: "skillLibrary", skillLibraryDraftDirty: true })
    setConfirmDialogHandler(() => true)
    state().setActiveView("wiki")
    await vi.waitFor(() => expect(state().activeView).toBe("wiki"))
    expect(state().skillLibraryDraftDirty).toBe(false)
  })

  it("writingSkillLibrary 有未存草稿且用户取消 → 停留原视图", async () => {
    reset({ activeView: "writingSkillLibrary", writingSkillLibraryDraftDirty: true })
    denyDiscard()
    state().setActiveView("wiki")
    await Promise.resolve()
    await Promise.resolve()
    expect(state().activeView).toBe("writingSkillLibrary")
  })

  it("writingSkillLibrary 确认后切换并清 dirty", async () => {
    reset({ activeView: "writingSkillLibrary", writingSkillLibraryDraftDirty: true })
    setConfirmDialogHandler(() => true)
    state().setActiveView("search")
    await vi.waitFor(() => expect(state().activeView).toBe("search"))
    expect(state().writingSkillLibraryDraftDirty).toBe(false)
  })

  it("无 dirty 时保持同步切换，且序列守卫丢弃过期确认", async () => {
    let resolvePending!: (accepted: boolean) => void
    setConfirmDialogHandler(() => new Promise<boolean>((resolve) => {
      resolvePending = resolve
    }))
    reset({ activeView: "skillLibrary", skillLibraryDraftDirty: true })
    state().setActiveView("wiki")
    expect(state().activeView).toBe("skillLibrary")

    state().setSkillLibraryDraftDirty(false)
    state().setActiveView("search")
    expect(state().activeView).toBe("search")

    resolvePending(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(state().activeView).toBe("search")
  })

  it("无 dirty 时直接切换；切入 skillLibrary 保留其 dirty", () => {
    state().setActiveView("search")
    expect(state().activeView).toBe("search")
    reset({ skillLibraryDraftDirty: true })
    state().setActiveView("skillLibrary")
    expect(state().skillLibraryDraftDirty).toBe(true)
  })
})

describe("技能库选中守卫", () => {
  it("setSelectedSkillLibrarySkillId 同值 → 空更新（引用不变）", () => {
    reset({ selectedSkillLibrarySkillId: "s1" })
    state().setSelectedSkillLibrarySkillId("s1")
    expect(state().selectedSkillLibrarySkillId).toBe("s1")
  })

  it("dirty 且用户取消 → 保留旧选中", async () => {
    reset({ selectedSkillLibrarySkillId: "old", skillLibraryDraftDirty: true })
    setConfirmDialogHandler(() => false)
    state().setSelectedSkillLibrarySkillId("new")
    await Promise.resolve()
    await Promise.resolve()
    expect(state().selectedSkillLibrarySkillId).toBe("old")
    expect(state().skillLibraryDraftDirty).toBe(true)
  })

  it("dirty 且用户确认 → 切换并清 dirty", async () => {
    reset({ selectedSkillLibrarySkillId: "old", skillLibraryDraftDirty: true })
    setConfirmDialogHandler(() => true)
    state().setSelectedSkillLibrarySkillId("new")
    await vi.waitFor(() => expect(state().selectedSkillLibrarySkillId).toBe("new"))
    expect(state().skillLibraryDraftDirty).toBe(false)
  })

  it("setSelectedWritingSkillLibrarySkillId 同值/取消/确认三态", async () => {
    reset({ selectedWritingSkillLibrarySkillId: "w1" })
    state().setSelectedWritingSkillLibrarySkillId("w1")
    expect(state().selectedWritingSkillLibrarySkillId).toBe("w1")

    reset({ selectedWritingSkillLibrarySkillId: "w1", writingSkillLibraryDraftDirty: true })
    setConfirmDialogHandler(() => false)
    state().setSelectedWritingSkillLibrarySkillId("w2")
    await Promise.resolve()
    await Promise.resolve()
    expect(state().selectedWritingSkillLibrarySkillId).toBe("w1")

    setConfirmDialogHandler(() => true)
    state().setSelectedWritingSkillLibrarySkillId("w2")
    await vi.waitFor(() => expect(state().selectedWritingSkillLibrarySkillId).toBe("w2"))
    expect(state().writingSkillLibraryDraftDirty).toBe(false)
  })

  it("draft dirty 开关直接赋值", () => {
    state().setSkillLibraryDraftDirty(true)
    expect(state().skillLibraryDraftDirty).toBe(true)
    state().setWritingSkillLibraryDraftDirty(true)
    expect(state().writingSkillLibraryDraftDirty).toBe(true)
  })
})

describe("轻量计数器与直接赋值器", () => {
  it("bumpBindingVersion 递增", () => {
    state().bumpBindingVersion()
    state().bumpBindingVersion()
    expect(state().bindingVersion).toBe(2)
  })

  it("setSelectedReviewDimension / setMcpConfig / setSelectedReviewFilePath", () => {
    state().setSelectedReviewDimension("thrill")
    expect(state().selectedReviewDimension).toBe("thrill")
    const cfg = { servers: [] } as unknown as NonNullable<ReturnType<typeof state>["mcpConfig"]>
    state().setMcpConfig(cfg)
    expect(state().mcpConfig).toBe(cfg)
    state().setSelectedReviewFilePath("ch01.md")
    expect(state().selectedReviewFilePath).toBe("ch01.md")
  })

  it("setAiWorkflowMode 直接赋值", () => {
    state().setAiWorkflowMode("strict")
    expect(state().aiWorkflowMode).toBe("strict")
  })

  it("bumpDataVersion / requestChapterCreate 递增", () => {
    state().bumpDataVersion()
    expect(state().dataVersion).toBe(1)
    state().requestChapterCreate()
    state().requestChapterCreate()
    expect(state().chapterCreateNonce).toBe(2)
  })
})

describe("cancelReviewRun", () => {
  it("无 reviewRun → 状态保持 null", () => {
    state().cancelReviewRun()
    expect(state().reviewRun).toBeNull()
  })

  it("reviewRun 未 running → 原样返回（running 仍 falsy）", () => {
    reset({ reviewRun: { running: false } as never })
    state().cancelReviewRun()
    expect(state().reviewRun?.running).toBe(false)
  })

  it("running → abort 级联并收敛为非 running", () => {
    const abort = vi.fn()
    reset({
      reviewRun: { running: true, runId: "r1" } as never,
      reviewRunAbortController: { abort } as unknown as AbortController,
    })
    state().cancelReviewRun()
    expect(abort).toHaveBeenCalled()
    expect(state().reviewRun?.running).toBe(false)
    expect(state().reviewRun?.error).toBeUndefined()
  })

  it("running 但无 AbortController → 同样收敛且不抛错", () => {
    reset({ reviewRun: { running: true, runId: "r2" } as never, reviewRunAbortController: null })
    state().cancelReviewRun()
    expect(state().reviewRun?.running).toBe(false)
  })
})

describe("setOfflineMode", () => {
  it("开/关同步写 localStorage、更新 state 并同步至 Rust 物理断网层", () => {
    state().setOfflineMode(true)
    expect(state().offlineMode).toBe(true)
    expect(mem["niko-buddy-offline-mode"]).toBe("1")
    expect(privacyMocks.syncAirGapModeToRust).toHaveBeenCalledWith(true)
    state().setOfflineMode(false)
    expect(state().offlineMode).toBe(false)
    expect(mem["niko-buddy-offline-mode"]).toBe("0")
    expect(privacyMocks.syncAirGapModeToRust).toHaveBeenCalledWith(false)
  })
})

describe("finalChapterSave 清理与切项目复位（R2-U04）", () => {
  it("setProject 切项目时清空陈旧 finalChapterSave；同项目更新保留", () => {
    reset({
      project: { name: "A", path: "C:\\novels\\a" } as never,
      finalChapterSave: {
        projectPath: "C:/novels/a",
        filePath: "C:/novels/a/wiki/chapters/ch1.md",
        saving: false,
        phase: "saved",
      },
    })

    // 同一路径不同斜杠更新 project 对象时保留 finalChapterSave
    state().setProject({ name: "A", path: "C:/novels/a" } as never)
    expect(state().finalChapterSave?.phase).toBe("saved")

    // 切换到项目 B 时自动清空
    state().setProject({ name: "B", path: "C:/novels/b" } as never)
    expect(state().finalChapterSave).toBeNull()
  })

  it("clearFinalChapterSaveForPath 归一化匹配且非 saving 时清空，saving 期或异路径保留", () => {
    reset({
      finalChapterSave: {
        projectPath: "C:/novels/a",
        filePath: "C:\\novels\\a\\wiki\\chapters\\ch1.md",
        saving: false,
        phase: "saved",
      },
    })

    // 异路径不清空
    state().clearFinalChapterSaveForPath("C:/novels/a/wiki/chapters/ch2.md")
    expect(state().finalChapterSave).not.toBeNull()

    // 归一化同路径且非 saving 清空
    state().clearFinalChapterSaveForPath("C:/novels/a/wiki/chapters/ch1.md")
    expect(state().finalChapterSave).toBeNull()

    // saving 态不清空
    reset({
      finalChapterSave: {
        projectPath: "C:/novels/a",
        filePath: "C:/novels/a/wiki/chapters/ch1.md",
        saving: true,
        phase: "saving",
      },
    })
    state().clearFinalChapterSaveForPath("C:/novels/a/wiki/chapters/ch1.md")
    expect(state().finalChapterSave?.phase).toBe("saving")
  })
})

describe("REV2-041 & REV2-042: setFileTree 空项目守卫与导航/优化预设草稿原子守卫", () => {
  it("REV2-041: setFileTree([]) 在已打开项目时保留归一化 fileTreeProjectPath，无项目时置 null", () => {
    reset({ project: { id: "p1", name: "空书", path: "C:\\novels\\empty-book" } as never })
    state().setFileTree([])
    expect(state().fileTree).toEqual([])
    expect(state().fileTreeProjectPath).toBe("C:/novels/empty-book")

    reset({ project: null })
    state().setFileTree([])
    expect(state().fileTreeProjectPath).toBeNull()
  })

  it("REV2-042: setActiveView 直接切换时清理陈旧 returnContext 与未消费的 pendingBookOptimizationPreset", () => {
    reset({
      activeView: "soul",
      returnContext: { view: "wiki", filePath: "/book/ch1.md", label: "返回正文" },
      pendingBookOptimizationPreset: "legacy_polish",
    })
    state().setActiveView("graph")
    expect(state().activeView).toBe("graph")
    expect(state().returnContext).toBeNull()
    expect(state().pendingBookOptimizationPreset).toBeNull()
  })

  it("REV2-042: navigateWithReturn 在草稿守卫被取消时零状态变更，确认后原子提交", async () => {
    reset({
      activeView: "settings",
      settingsDraftDirty: true,
      selectedFile: "/book/ch1.md",
      returnContext: null,
      worldLibraryTarget: null,
      selectedSoulTab: "project",
    })
    setConfirmDialogHandler(() => false)
    state().navigateWithReturn("worldLibrary", {
      label: "返回设置",
      worldLibraryTarget: { sectionId: "validation" },
      soulTab: "workstation",
    })
    await Promise.resolve()
    await Promise.resolve()

    // 取消后零字段被提前污染
    expect(state().activeView).toBe("settings")
    expect(state().settingsDraftDirty).toBe(true)
    expect(state().returnContext).toBeNull()
    expect(state().worldLibraryTarget).toBeNull()
    expect(state().selectedSoulTab).toBe("project")

    // 用户确认后原子切换并写入全部上下文
    setConfirmDialogHandler(() => true)
    state().navigateWithReturn("worldLibrary", {
      label: "返回设置",
      worldLibraryTarget: { sectionId: "validation" },
      soulTab: "workstation",
    })
    await vi.waitFor(() => expect(state().activeView).toBe("worldLibrary"))
    expect(state().settingsDraftDirty).toBe(false)
    expect(state().returnContext).toEqual({
      view: "settings",
      filePath: "/book/ch1.md",
      label: "返回设置",
    })
    expect(state().worldLibraryTarget).toEqual({ sectionId: "validation" })
    expect(state().selectedSoulTab).toBe("workstation")
  })

  it("REV2-042: returnToOrigin 尊重草稿守卫（取消保留上下文，确认恢复并清空）", async () => {
    reset({
      activeView: "settings",
      settingsDraftDirty: true,
      selectedFile: "/book/ch2.md",
      returnContext: { view: "wiki", filePath: "/book/ch1.md", label: "返回正文" },
    })
    setConfirmDialogHandler(() => false)
    state().returnToOrigin()
    await Promise.resolve()
    await Promise.resolve()
    expect(state().activeView).toBe("settings")
    expect(state().selectedFile).toBe("/book/ch2.md")
    expect(state().returnContext?.view).toBe("wiki")

    setConfirmDialogHandler(() => true)
    state().returnToOrigin()
    await vi.waitFor(() => expect(state().activeView).toBe("wiki"))
    expect(state().selectedFile).toBe("/book/ch1.md")
    expect(state().returnContext).toBeNull()
    expect(state().settingsDraftDirty).toBe(false)
  })

  it("REV2-042: openBookOptimization 尊重草稿守卫，取消时清未消费 preset 且不跳转，确认后原子生效", async () => {
    reset({
      activeView: "skillLibrary",
      skillLibraryDraftDirty: true,
      selectedReviewDimension: "thrill",
      pendingBookOptimizationPreset: "legacy_polish",
      returnContext: { view: "wiki", filePath: null },
    })
    setConfirmDialogHandler(() => false)
    state().openBookOptimization("serial_threshold_repair")
    await Promise.resolve()
    await Promise.resolve()

    expect(state().activeView).toBe("skillLibrary")
    expect(state().skillLibraryDraftDirty).toBe(true)
    expect(state().selectedReviewDimension).toBe("thrill")
    expect(state().pendingBookOptimizationPreset).toBeNull()

    setConfirmDialogHandler(() => true)
    state().openBookOptimization("serial_threshold_repair")
    await vi.waitFor(() => expect(state().activeView).toBe("reviewCenter"))
    expect(state().skillLibraryDraftDirty).toBe(false)
    expect(state().selectedReviewDimension).toBe("book-optimization")
    expect(state().pendingBookOptimizationPreset).toBe("serial_threshold_repair")
    expect(state().returnContext).toBeNull()

    // 在 reviewCenter 切到其他维度或视图时清空未消费 preset
    state().setSelectedReviewDimension("consistency")
    expect(state().pendingBookOptimizationPreset).toBeNull()
  })
})

describe("P0-1: setProject 跨项目 novelConfig 权限隔离（防 opt-in 开关跨书串权）", () => {
  it("切换项目或关闭项目时重置 opt-in 与托管模式，同项目斜杠归一保留配置", () => {
    reset({
      project: { id: "a", name: "书A", path: "C:\\novels\\a" } as never,
      novelConfig: {
        ...DEFAULT_NOVEL_CONFIG,
        enableProjectLifecycleTools: true,
        enableAntigravitySubagentTool: true,
        enableUserMcpTools: true,
        mainControlAutonomyMode: "high_autonomy",
        chapterTargetChars: 4500,
      },
    })

    // 同一项目路径不同斜杠更新：保留当前配置
    state().setProject({ id: "a", name: "书A", path: "C:/novels/a" } as never)
    expect(state().novelConfig.enableAntigravitySubagentTool).toBe(true)
    expect(state().novelConfig.chapterTargetChars).toBe(4500)

    // 切换到项目 B：整份 novelConfig 重置为默认安全态（所有 opt-in 归 false，托管模式归 standard）
    state().setProject({ id: "b", name: "书B", path: "C:/novels/b" } as never)
    expect(state().novelConfig.enableProjectLifecycleTools).toBe(false)
    expect(state().novelConfig.enableAntigravitySubagentTool).toBe(false)
    expect(state().novelConfig.enableUserMcpTools).toBe(false)
    expect(state().novelConfig.mainControlAutonomyMode).toBe("standard")
    expect(state().novelConfig.chapterTargetChars).toBe(DEFAULT_NOVEL_CONFIG.chapterTargetChars)

    // 从无项目（null）打开新项目：即使内存残留旧权限开关也必须清空为安全默认
    reset({
      project: null,
      novelConfig: {
        ...DEFAULT_NOVEL_CONFIG,
        enableProjectLifecycleTools: true,
        enableAntigravitySubagentTool: true,
        enableUserMcpTools: true,
        mainControlAutonomyMode: "high_autonomy",
      },
    })
    state().setProject({ id: "c", name: "书C", path: "C:/novels/c" } as never)
    expect(state().novelConfig.enableProjectLifecycleTools).toBe(false)
    expect(state().novelConfig.enableAntigravitySubagentTool).toBe(false)
    expect(state().novelConfig.enableUserMcpTools).toBe(false)
    expect(state().novelConfig.mainControlAutonomyMode).toBe("standard")

    // 关闭项目（切回 null）：同样重置为默认安全态
    state().setNovelConfig({ enableAntigravitySubagentTool: true, mainControlAutonomyMode: "high_autonomy" })
    state().setProject(null)
    expect(state().novelConfig.enableAntigravitySubagentTool).toBe(false)
    expect(state().novelConfig.mainControlAutonomyMode).toBe("standard")
  })
})

describe("BUG-06: wiki-store 切项目重置补漏与全局配置保护", () => {
  it("clearTransientTaskState 在清空 reviewRun 前先中止 reviewRunAbortController", () => {
    const ac = new AbortController()
    reset({
      reviewRun: {
        runId: "rev-bug06-1",
        running: true,
        chapterNumber: 4,
        chapterTitle: "第四章",
        startedAt: 100,
        results: [],
      } as never,
      reviewRunAbortController: ac,
    })

    state().clearTransientTaskState()

    expect(ac.signal.aborted).toBe(true)
    expect(state().reviewRun).toBeNull()
    expect(state().reviewRunAbortController).toBeNull()
  })

  it("setProject 切项目与项目重置回调均先中止审查并清空项目遗留态，同时保留 llmConfig 与 theme", async () => {
    const { runRegisteredProjectResetCallbacks } = await import("@/lib/project-reset-registry")
    const ac1 = new AbortController()
    const savedLlm = {
      ...state().llmConfig,
      provider: "anthropic" as const,
      model: "claude-opus-4-6",
      apiKey: "sk-keep-me",
    }

    reset({
      project: { id: "a", name: "书A", path: "C:/novels/a" } as never,
      fileContent: "项目 A 的正文内容",
      selectedReviewFilePath: "chapters/ch01.md",
      thrilSoftGateAcknowledgedByChapter: { "1": true, "2": true },
      selectedDismantlingProjectId: "dismantle-a",
      reviewRun: {
        runId: "rev-a",
        running: true,
        chapterNumber: 1,
        chapterTitle: "第一章",
        startedAt: 1,
        results: [],
      } as never,
      reviewRunAbortController: ac1,
      llmConfig: savedLlm,
      theme: "paper-ink",
    })

    // 1) 通过项目重置注册表触发清理
    runRegisteredProjectResetCallbacks()

    expect(ac1.signal.aborted).toBe(true)
    expect(state().reviewRun).toBeNull()
    expect(state().reviewRunAbortController).toBeNull()
    expect(state().fileContent).toBe("")
    expect(state().selectedReviewFilePath).toBe("")
    expect(state().thrilSoftGateAcknowledgedByChapter).toEqual({})
    expect(state().selectedDismantlingProjectId).toBeNull()
    // 应用级全局配置不受影响
    expect(state().llmConfig).toEqual(savedLlm)
    expect(state().theme).toBe("paper-ink")

    // 2) 通过 setProject 切换到另一项目同样完整清理并中止在途审查
    const ac2 = new AbortController()
    reset({
      project: { id: "a", name: "书A", path: "C:/novels/a" } as never,
      fileContent: "再次残留的正文",
      selectedReviewFilePath: "chapters/ch02.md",
      thrilSoftGateAcknowledgedByChapter: { "2": true },
      selectedDismantlingProjectId: "dismantle-a2",
      reviewRun: {
        runId: "rev-a2",
        running: true,
        chapterNumber: 2,
        chapterTitle: "第二章",
        startedAt: 2,
        results: [],
      } as never,
      reviewRunAbortController: ac2,
      llmConfig: savedLlm,
      theme: "deep-blue",
    })

    state().setProject({ id: "b", name: "书B", path: "C:/novels/b" } as never)

    expect(ac2.signal.aborted).toBe(true)
    expect(state().reviewRun).toBeNull()
    expect(state().reviewRunAbortController).toBeNull()
    expect(state().fileContent).toBe("")
    expect(state().selectedReviewFilePath).toBe("")
    expect(state().thrilSoftGateAcknowledgedByChapter).toEqual({})
    expect(state().selectedDismantlingProjectId).toBeNull()
    expect(state().llmConfig).toEqual(savedLlm)
    expect(state().theme).toBe("deep-blue")
  })
})

describe("Wave 2C: 启动时持久化 offlineMode 自动同步 Rust Air-Gap", () => {
  it("冷启动读到 offlineMode=1 时自动调用 syncAirGapModeToRust(true)", async () => {
    mem["niko-buddy-offline-mode"] = "1"
    privacyMocks.syncAirGapModeToRust.mockClear()
    vi.resetModules()
    const freshMod = await import("./wiki-store")
    expect(freshMod.useWikiStore.getState().offlineMode).toBe(true)
    expect(privacyMocks.syncAirGapModeToRust).toHaveBeenCalledWith(true)
  })
})
