// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * main-control-steward-ops.spec — 运维总管（ops / ops-bridge）、安全策略（policy）、
 * 视图注册表（registry）与纯内存长作业桥（job-hub）全分支确定性单测。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Tool } from "@/lib/agent/types"
import type { McpConfig } from "@/lib/mcp/config"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import { runRegisteredProjectResetCallbacks } from "@/lib/project-reset-registry"
import type { AppActiveView, LlmConfig, NovelConfig } from "@/types/app-config"
import {
  registerNovelHostPorts,
  resetNovelHostPortsForTest,
  type NovelWikiStatePort,
} from "../host-port"
import {
  cancelStewardJob,
  getStewardJob,
  listStewardJobs,
  resetStewardJobs,
  startStewardJob,
  subscribeStewardJobs,
} from "./main-control-job-hub"
import { createMaintenanceOpsStudioTool } from "./main-control-steward-ops"
import {
  executeBridgedMaintenanceOpsAction,
  isBridgedMaintenanceOpsAction,
  isSafeTrashStamp,
  previewBridgedMaintenanceOpsAction,
} from "./main-control-steward-ops-bridge"
import {
  applyAutonomyModeToTool,
  redactSecretFields,
  stewardCatchFallback,
  tryStewardBumpDataVersion,
} from "./main-control-steward-policy"
import { createUiNavigateTool } from "./main-control-steward-registry"

const hoisted = vi.hoisted(() => ({
  invoke: vi.fn(),
  listDirectory: vi.fn(),
  getMcpServerStatus: vi.fn(),
  getTrustedWorkspaceRoots: vi.fn(),
  isTauri: vi.fn(() => false),
  getRecentProjects: vi.fn(),
  loadMcpConfig: vi.fn(),
  saveMcpConfig: vi.fn(),
  listSnapshots: vi.fn(),
  loadCharacterStates: vi.fn(),
  listTrash: vi.fn(),
  moveDomainToTrash: vi.fn(),
  statAllDomains: vi.fn(),
  restoreDomainFromTrash: vi.fn(),
  listChapterDrafts: vi.fn(),
  inspectExportableChapters: vi.fn(),
  loadForeshadowingTracker: vi.fn(),
  persistNovelConfigPatch: vi.fn(),
  loadNovelSessionStatus: vi.fn(),
  closureToolsOverride: null as (() => Tool[]) | null,
  projectToolsOverride: null as (() => Tool[]) | null,
  antigravityToolsOverride: null as (() => Tool[]) | null,
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: hoisted.invoke,
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return { ...actual, listDirectory: hoisted.listDirectory }
})

vi.mock("@/commands/mcp-server", () => ({
  getMcpServerStatus: hoisted.getMcpServerStatus,
  getTrustedWorkspaceRoots: hoisted.getTrustedWorkspaceRoots,
}))

vi.mock("@/lib/platform", () => ({
  isTauri: hoisted.isTauri,
}))

vi.mock("@/lib/project-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/project-store")>()
  return {
    ...actual,
    getRecentProjects: hoisted.getRecentProjects,
    loadMcpConfig: hoisted.loadMcpConfig,
    saveMcpConfig: hoisted.saveMcpConfig,
  }
})

vi.mock("../chapter/chapter-ingest-snapshot-io", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/chapter-ingest-snapshot-io")>()
  return {
    ...actual,
    listSnapshots: hoisted.listSnapshots,
  }
})

vi.mock("../character/character-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../character/character-state")>()
  return {
    ...actual,
    loadCharacterStates: hoisted.loadCharacterStates,
  }
})

vi.mock("../export-kit/data-manager", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../export-kit/data-manager")>()
  return {
    ...actual,
    listTrash: hoisted.listTrash,
    moveDomainToTrash: hoisted.moveDomainToTrash,
    statAllDomains: hoisted.statAllDomains,
    restoreDomainFromTrash: hoisted.restoreDomainFromTrash,
  }
})

vi.mock("../chapter/draft-manager", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/draft-manager")>()
  return {
    ...actual,
    listChapterDrafts: hoisted.listChapterDrafts,
    getDraftGateStatus: (d: { adoptionGate?: { status?: string }; partial?: boolean }) =>
      d.adoptionGate?.status ?? (d.partial ? "partial" : "unassessed"),
    readDraftChapterNumber: (name: string) => {
      const m = /第(\d+)章|^chapter[- ](\d+)/i.exec(name)
      const raw = m?.[1] ?? m?.[2]
      return raw ? Number(raw) : undefined
    },
  }
})

vi.mock("../export-kit/export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../export-kit/export")>()
  return {
    ...actual,
    inspectExportableChapters: hoisted.inspectExportableChapters,
  }
})

vi.mock("../planning/foreshadowing-tracker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning/foreshadowing-tracker")>()
  return {
    ...actual,
    loadForeshadowingTracker: hoisted.loadForeshadowingTracker,
  }
})

vi.mock("../novel-config-persist", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../novel-config-persist")>()
  return {
    ...actual,
    persistNovelConfigPatch: hoisted.persistNovelConfigPatch,
  }
})

vi.mock("../novel-session-status", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../novel-session-status")>()
  return {
    ...actual,
    loadNovelSessionStatus: hoisted.loadNovelSessionStatus,
  }
})

vi.mock("./main-control-closure-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./main-control-closure-tools")>()
  return {
    ...actual,
    createMainControlClosureTools: (...args: Parameters<typeof actual.createMainControlClosureTools>) =>
      hoisted.closureToolsOverride
        ? hoisted.closureToolsOverride()
        : actual.createMainControlClosureTools(...args),
  }
})

vi.mock("./main-control-project-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./main-control-project-tools")>()
  return {
    ...actual,
    createMainControlProjectTools: (...args: Parameters<typeof actual.createMainControlProjectTools>) =>
      hoisted.projectToolsOverride
        ? hoisted.projectToolsOverride()
        : actual.createMainControlProjectTools(...args),
  }
})

vi.mock("./main-control-antigravity-tool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./main-control-antigravity-tool")>()
  return {
    ...actual,
    createMainControlAntigravitySubagentTools: (
      ...args: Parameters<typeof actual.createMainControlAntigravitySubagentTools>
    ) =>
      hoisted.antigravityToolsOverride
        ? hoisted.antigravityToolsOverride()
        : actual.createMainControlAntigravitySubagentTools(...args),
  }
})

const TEST_LLM: LlmConfig = {
  provider: "openai",
  model: "gpt-ops-test",
  apiKey: "sk-secret-ops-token-123",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128000,
}

function makeWikiState(overrides: Partial<NovelWikiStatePort> = {}): NovelWikiStatePort {
  return {
    project: { id: "proj-1", name: "测试长篇", path: "/proj" },
    activeView: "workbench",
    fileTree: [],
    selectedFile: null,
    fileContent: "",
    dataVersion: 1,
    chatDockPosition: "right",
    focusMode: false,
    theme: "light",
    uiFontSizeScale: 1,
    aiChatModel: "claude-chat",
    defaultLlmModel: "claude-default",
    offlineMode: false,
    novelMode: true,
    outputLanguage: "zh-CN",
    llmConfig: TEST_LLM,
    embeddingConfig: {
      provider: "none",
      model: "",
      apiKey: "",
      ollamaUrl: "",
      customEndpoint: "",
    },
    rerankConfig: {
      enabled: false,
      provider: "none",
      model: "",
      apiKey: "",
      endpoint: "",
      topK: 10,
    },
    searchApiConfig: {
      provider: "none",
      apiKey: "",
      endpoint: "",
    },
    multimodalConfig: {
      enabled: false,
      provider: "none",
      model: "",
      apiKey: "",
      endpoint: "",
    },
    proxyConfig: { enabled: false, url: "" },
    scheduledImportConfig: { enabled: false, intervalMinutes: 60 },
    sourceWatchConfig: { enabled: false },
    novelConfig: { ...DEFAULT_NOVEL_CONFIG, reviewModel: "gpt-review" },
    revisionFeedbackWindowConfig: { enabled: true, maxEntries: 10 },
    providerConfigs: {},
    mcpConfig: null,
    reviewRun: null,
    reviewRunAbortController: null,
    thrilSoftGateAcknowledgedByChapter: {},
    setFileTree: vi.fn(),
    setActiveView: vi.fn(),
    setSelectedFile: vi.fn(),
    setFileContent: vi.fn(),
    setChatDockPosition: vi.fn(),
    setFocusMode: vi.fn(),
    setTheme: vi.fn(),
    setUiFontSizeScale: vi.fn(),
    setOfflineMode: vi.fn(),
    setDefaultLlmModel: vi.fn(),
    setAiChatModel: vi.fn(),
    setScheduledImportConfig: vi.fn(),
    setNovelConfig: vi.fn(),
    setCommunitySummaryError: vi.fn(),
    setReviewRun: vi.fn(),
    finishReviewRun: vi.fn(),
    bumpDataVersion: vi.fn(),
    ...overrides,
  } as unknown as NovelWikiStatePort
}

function registerWikiStore(state: NovelWikiStatePort) {
  registerNovelHostPorts({
    wikiStore: {
      getState: () => state,
      setState: vi.fn(),
    },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  hoisted.isTauri.mockReturnValue(false)
  hoisted.closureToolsOverride = null
  hoisted.projectToolsOverride = null
  hoisted.antigravityToolsOverride = null
  resetStewardJobs()
  resetNovelHostPortsForTest()
})

afterEach(() => {
  resetStewardJobs()
  resetNovelHostPortsForTest()
})

describe("main-control-steward-ops 工作台、状态总览、ACP、书架与备份恢复", () => {
  it("inspect_workbench_overview 与 inspect_status_dashboard 覆盖完整数据与全降级分支", async () => {
    registerWikiStore(makeWikiState())
    let releaseJob!: () => void
    const runningJob = startStewardJob({
      kind: "snapshot_scan",
      projectPath: "/proj",
      title: "后台扫库",
      progressTotal: 10,
      run: async () => {
        await new Promise<void>((resolve) => {
          releaseJob = resolve
        })
        return { summary: "done" }
      },
    })
    startStewardJob({
      kind: "book_analysis",
      projectPath: "/proj",
      title: "已完成拆书",
      run: async () => ({ summary: "ok" }),
    })
    await Promise.resolve()

    hoisted.inspectExportableChapters.mockResolvedValue({
      finalCount: 15,
      draftCount: 2,
      minChapter: 1,
      maxChapter: 15,
      totalWords: 45000,
      finalChapters: [{ chapterNumber: 1, title: "第一章" }],
    })
    hoisted.listChapterDrafts.mockResolvedValue([{ id: "d1" }])
    hoisted.loadNovelSessionStatus.mockResolvedValue({
      status: "in_progress",
      current_task: { checkpoint_stage: "drafting" },
      canon_migration: { state: "done" },
    })
    hoisted.listSnapshots.mockResolvedValue(["s1", "s2"])
    hoisted.loadCharacterStates.mockResolvedValue({ characters: [{ characterName: "主角" }] })
    hoisted.loadForeshadowingTracker.mockResolvedValue({
      items: [
        { id: "f1", status: "planted" },
        { id: "f2", status: "resolved" },
        { id: "f3", status: "abandoned" },
      ],
    })

    const tool = createMaintenanceOpsStudioTool("/proj")
    const wbJson = JSON.parse(await tool.execute({ action: "inspect_workbench_overview" })) as {
      projectName: string | null
      activeView: string | null
      finalChapterCount: number
      totalWords: number
      activeStewardJobs: Array<{ id: string }>
    }
    expect(wbJson.projectName).toBe("测试长篇")
    expect(wbJson.activeView).toBe("workbench")
    expect(wbJson.finalChapterCount).toBe(15)
    expect(wbJson.totalWords).toBe(45000)
    expect(wbJson.activeStewardJobs.map((j) => j.id)).toEqual([runningJob.id])

    const dashJson = JSON.parse(await tool.execute({ action: "inspect_status_dashboard" })) as {
      characterStateCount: number
      foreshadowTotal: number
      foreshadowOpenCount: number
      canonMigration: { state: string } | null
    }
    expect(dashJson.characterStateCount).toBe(1)
    expect(dashJson.foreshadowTotal).toBe(3)
    expect(dashJson.foreshadowOpenCount).toBe(1)
    expect(dashJson.canonMigration).toEqual({ state: "done" })

    releaseJob?.()

    // 全降级且无 wikiStore
    resetNovelHostPortsForTest()
    hoisted.inspectExportableChapters.mockRejectedValue(new Error("fs err"))
    hoisted.listChapterDrafts.mockRejectedValue(new Error("draft err"))
    hoisted.loadNovelSessionStatus.mockRejectedValue(new Error("status err"))
    hoisted.listSnapshots.mockRejectedValue(new Error("snap err"))
    hoisted.loadCharacterStates.mockRejectedValue(new Error("char err"))
    hoisted.loadForeshadowingTracker.mockRejectedValue(new Error("fs err"))

    const wbFallback = JSON.parse(await tool.execute({ action: "inspect_workbench_overview" })) as {
      projectName: unknown
      finalChapterCount: number
      lifecycleStatus: unknown
    }
    expect(wbFallback.projectName).toBeNull()
    expect(wbFallback.finalChapterCount).toBe(0)
    expect(wbFallback.lifecycleStatus).toBeNull()

    const dashFallback = JSON.parse(await tool.execute({ action: "inspect_status_dashboard" })) as {
      characterStateCount: number
      foreshadowTotal: number
      canonMigration: unknown
    }
    expect(dashFallback.characterStateCount).toBe(0)
    expect(dashFallback.foreshadowTotal).toBe(0)
    expect(dashFallback.canonMigration).toBeNull()

    // Wave D: finalChapterCount=0 且 readyDraftCount>=2 时主动输出高优先级 memoryGapWarning
    hoisted.inspectExportableChapters.mockResolvedValueOnce({
      finalCount: 0,
      draftCount: 2,
      totalWords: 0,
      finalChapters: [],
    } as never)
    hoisted.listSnapshots.mockResolvedValueOnce([])
    hoisted.loadNovelSessionStatus.mockResolvedValueOnce(null)
    hoisted.loadCharacterStates.mockResolvedValueOnce({ characters: [], lastUpdated: "" } as never)
    hoisted.loadForeshadowingTracker.mockResolvedValueOnce({ items: [], lastUpdated: "" } as never)
    hoisted.listChapterDrafts.mockResolvedValueOnce([
      { id: "r1", chapterName: "第01章", content: "正文1", createdAt: 1, status: "draft", adoptionGate: { status: "passed" } },
      { id: "r2", chapterName: "第02章", content: "正文2", createdAt: 2, status: "draft", adoptionGate: { status: "passed" } },
    ])
    const gapDash = JSON.parse(await tool.execute({ action: "inspect_status_dashboard" })) as {
      readyDraftCount: number
      memoryGapWarning: { severity: string; code: string } | null
    }
    expect(gapDash.readyDraftCount).toBe(2)
    expect(gapDash.memoryGapWarning?.severity).toBe("high")
    expect(gapDash.memoryGapWarning?.code).toBe("FORMAL_MEMORY_GAP")
  })

  it("inspect_acp_status 与 inspect_bookshelf 覆盖非 Tauri、Tauri 成功/失败、空路径与默认受信任根目录", async () => {
    const toolOff = createMaintenanceOpsStudioTool("/proj")
    const acpOff = JSON.parse(await toolOff.execute({ action: "inspect_acp_status" })) as {
      antigravitySubagentEnabled: boolean
      subagentDelegateHint: string
      localMcpServer: unknown
    }
    expect(acpOff.antigravitySubagentEnabled).toBe(false)
    expect(acpOff.subagentDelegateHint).toContain("当前未启用")
    expect(acpOff.localMcpServer).toBeNull()

    hoisted.isTauri.mockReturnValue(true)
    hoisted.getMcpServerStatus.mockResolvedValueOnce({
      running: true,
      port: 3901,
      scope: "local",
      authToken: "secret-should-not-leak",
    })
    const toolOn = createMaintenanceOpsStudioTool("/proj", { enableAntigravitySubagentTool: true })
    const acpOnRaw = await toolOn.execute({ action: "inspect_acp_status" })
    expect(acpOnRaw).not.toContain("secret-should-not-leak")
    const acpOn = JSON.parse(acpOnRaw) as {
      antigravitySubagentEnabled: boolean
      subagentDelegateHint: string
      localMcpServer: { running: boolean; port: number; scope: string } | null
    }
    expect(acpOn.antigravitySubagentEnabled).toBe(true)
    expect(acpOn.subagentDelegateHint).toContain("已启用受控")
    expect(acpOn.localMcpServer).toEqual({ running: true, port: 3901, scope: "local" })

    // Tauri 下 getMcpServerStatus 异常降级
    hoisted.getMcpServerStatus.mockRejectedValueOnce(new Error("mcp offline"))
    const acpFallback = JSON.parse(await toolOn.execute({ action: "inspect_acp_status" })) as {
      localMcpServer: unknown
    }
    expect(acpFallback.localMcpServer).toBeNull()

    // inspect_bookshelf 允许空 projectPath，且使用默认 getTrustedWorkspaceRoots
    hoisted.getRecentProjects.mockResolvedValueOnce([{ name: "书A", path: "D:\\Books\\A" }])
    hoisted.getTrustedWorkspaceRoots.mockResolvedValueOnce(["D:\\Books"])
    const emptyPathTool = createMaintenanceOpsStudioTool("")
    const shelfJson = JSON.parse(await emptyPathTool.execute({ action: "inspect_bookshelf" })) as {
      currentProjectPath: string | null
      totalProjects: number
      trustedWorkspaceRoots: string[]
    }
    expect(shelfJson.currentProjectPath).toBeNull()
    expect(shelfJson.totalProjects).toBe(1)
    expect(shelfJson.trustedWorkspaceRoots).toEqual(["D:/Books"])

    // options.getTrustedWorkspaceRoots 覆盖分支
    const customRootsTool = createMaintenanceOpsStudioTool("/proj", {
      getTrustedWorkspaceRoots: async () => ["/trusted/root"],
    })
    hoisted.getRecentProjects.mockRejectedValueOnce(new Error("db err"))
    const shelfCustom = JSON.parse(await customRootsTool.execute({ action: "inspect_bookshelf" })) as {
      totalProjects: number
      trustedWorkspaceRoots: string[]
    }
    expect(shelfCustom.totalProjects).toBe(0)
    expect(shelfCustom.trustedWorkspaceRoots).toEqual(["/trusted/root"])
  })

  it("list_backups / create_backup / restore_backup 覆盖正常、注入钩子、Tauri 与非桌面路径及路径校验", async () => {
    hoisted.listDirectory.mockResolvedValueOnce([
      { name: "2026-12-01.zip", path: "/proj/backups/auto/2026-12-01.zip", is_dir: false },
      { name: "2026-12-02.ZIP", path: "/proj/backups/auto/2026-12-02.ZIP", is_dir: false },
      { name: "readme.txt", path: "/proj/backups/auto/readme.txt", is_dir: false },
      { name: "sub.zip", path: "/proj/backups/auto/sub.zip", is_dir: true },
    ])
    const tool = createMaintenanceOpsStudioTool("/proj")
    const listJson = JSON.parse(await tool.execute({ action: "list_backups" })) as {
      total: number
      backups: Array<{ name: string }>
    }
    expect(listJson.total).toBe(2)
    expect(listJson.backups.map((b) => b.name)).toEqual(["2026-12-02.ZIP", "2026-12-01.zip"])

    // create_backup：注入钩子、非 Tauri 拦截、Tauri invoke
    const invokeAutoBackup = vi.fn(async () => ({ file: "auto.zip", token: "secret-1" }))
    const hookTool = createMaintenanceOpsStudioTool("/proj", { invokeAutoBackup })
    const hookOut = await hookTool.execute({ action: "create_backup" })
    expect(invokeAutoBackup).toHaveBeenCalledWith({
      projectPath: "/proj",
      reason: "main-control-steward-backup",
    })
    expect(hookOut).not.toContain("secret-1")

    expect(await tool.execute({ action: "create_backup", reason: "发版前备份" })).toContain(
      "非 Tauri 桌面运行时",
    )

    hoisted.isTauri.mockReturnValue(true)
    hoisted.invoke.mockResolvedValueOnce({ zipPath: "/proj/backups/auto/now.zip", apiKey: "sk-hide" })
    const tauriCreateOut = await tool.execute({ action: "create_backup", reason: "手动备份" })
    expect(hoisted.invoke).toHaveBeenCalledWith("canon_auto_backup", {
      request: { projectPath: "/proj", reason: "手动备份" },
    })
    expect(tauriCreateOut).not.toContain("sk-hide")

    // restore_backup：缺失 zipPath / 非 .zip / 空根目录相对路径预览 / 注入钩子 / 非 Tauri / Tauri invoke
    expect(await tool.execute({ action: "restore_backup" })).toContain("必须提供项目内的 zipPath")
    expect(await tool.execute({ action: "restore_backup", zipPath: "/proj/backups/not-zip.txt" })).toContain(
      "仅允许恢复当前项目目录内的 .zip 备份包",
    )
    const emptyRootTool = createMaintenanceOpsStudioTool("")
    await expect(
      emptyRootTool.generatePreview?.({ action: "restore_backup", zipPath: "backups/a.zip" }),
    ).rejects.toThrow("仅允许恢复当前项目目录内的 .zip 备份包")

    // 合法相对路径预览与 Windows 绝对路径校验
    const validPreview = await tool.generatePreview?.({
      action: "restore_backup",
      zipPath: "backups/auto/snap.zip",
    })
    expect(validPreview).toContain("/proj/backups/auto/snap.zip")

    const winTool = createMaintenanceOpsStudioTool("D:\\Books\\Demo")
    const winPreview = await winTool.generatePreview?.({
      action: "restore_backup",
      zipPath: "D:\\Books\\Demo\\backups\\snap.zip",
    })
    expect(winPreview).toContain("D:/Books/Demo/backups/snap.zip")

    // 注入 invokeRestoreProject
    const bumpDataVersion = vi.fn()
    const invokeRestoreProject = vi.fn(async () => ({ restored: true, password: "p1" }))
    const restoreHookTool = createMaintenanceOpsStudioTool("/proj", {
      invokeRestoreProject,
      bumpDataVersion,
    })
    const restoreHookOut = await restoreHookTool.execute({
      action: "restore_backup",
      zipPath: "backups/auto/snap.zip",
    })
    expect(restoreHookOut).not.toContain("p1")
    expect(bumpDataVersion).toHaveBeenCalledTimes(1)

    // 非 Tauri 拦截
    hoisted.isTauri.mockReturnValue(false)
    expect(
      await tool.execute({ action: "restore_backup", zipPath: "/proj/backups/auto/snap.zip" }),
    ).toContain("非 Tauri 桌面运行时")

    // Tauri invoke 成功
    hoisted.isTauri.mockReturnValue(true)
    hoisted.invoke.mockResolvedValueOnce({ restoredFiles: 9, secret: "hidden" })
    const tauriRestoreOut = await tool.execute({
      action: "restore_backup",
      zipPath: "/proj/backups/auto/snap.zip",
    })
    expect(hoisted.invoke).toHaveBeenCalledWith("canon_restore_project", {
      request: { projectPath: "/proj", zipPath: "/proj/backups/auto/snap.zip" },
    })
    expect(tauriRestoreOut).not.toContain("hidden")
  })
})

describe("main-control-steward-ops 导出就绪、诊断、存储、缓存、路由、工作流与 MCP", () => {
  it("inspect_export_readiness / run_diagnostics / inspect_storage_stats / clean_orphan_cache", async () => {
    const tool = createMaintenanceOpsStudioTool("/proj", {
      llmConfig: TEST_LLM,
      novelConfig: { ...DEFAULT_NOVEL_CONFIG, autoPlanningEnabled: true },
    })

    // export_readiness ready=true 与 ready=false 与抛错兜底
    hoisted.inspectExportableChapters.mockResolvedValueOnce({
      finalCount: 3,
      draftCount: 1,
      minChapter: 1,
      maxChapter: 3,
      totalWords: 9000,
      finalChapters: [{ chapterNumber: 1, title: "一" }],
    })
    const readyJson = JSON.parse(await tool.execute({ action: "inspect_export_readiness" })) as {
      ready: boolean
      defaultExportDir: string
    }
    expect(readyJson.ready).toBe(true)
    expect(readyJson.defaultExportDir).toBe("/proj/exports")

    hoisted.inspectExportableChapters.mockResolvedValueOnce({
      finalCount: 0,
      draftCount: 2,
      minChapter: null,
      maxChapter: null,
      totalWords: 0,
      finalChapters: [],
    })
    expect((JSON.parse(await tool.execute({ action: "inspect_export_readiness" })) as { ready: boolean }).ready).toBe(
      false,
    )

    hoisted.inspectExportableChapters.mockRejectedValueOnce(new Error("export scan failed"))
    expect(await tool.execute({ action: "inspect_export_readiness" })).toContain(
      "错误：maintenance_ops_studio(inspect_export_readiness) 执行失败 - export scan failed",
    )

    // run_diagnostics：匹配 store、不匹配 store 与全缺省降级
    registerWikiStore(makeWikiState({ project: { id: "p2", name: "另一本书", path: "/other-proj" } }))
    hoisted.inspectExportableChapters.mockResolvedValueOnce({ finalCount: 2, totalWords: 1000 })
    hoisted.listSnapshots.mockResolvedValueOnce(["s1"])
    hoisted.listChapterDrafts.mockResolvedValueOnce([])
    const diagRaw = await tool.execute({ action: "run_diagnostics" })
    expect(diagRaw).not.toContain("sk-secret-ops-token-123")
    expect((JSON.parse(diagRaw) as { ok: boolean }).ok).toBe(true)

    // 无 options.llmConfig 但存在非匹配 wikiStore（命中 getOptionalWikiState()?.llmConfig 回退）与全缺省
    const bareTool = createMaintenanceOpsStudioTool("/proj")
    hoisted.inspectExportableChapters.mockRejectedValueOnce(new Error("err"))
    hoisted.listSnapshots.mockRejectedValueOnce(new Error("err"))
    hoisted.listChapterDrafts.mockRejectedValueOnce(new Error("err"))
    expect((JSON.parse(await bareTool.execute({ action: "run_diagnostics" })) as { ok: boolean }).ok).toBe(true)

    resetNovelHostPortsForTest()
    hoisted.inspectExportableChapters.mockResolvedValueOnce(null)
    hoisted.listSnapshots.mockResolvedValueOnce([])
    hoisted.listChapterDrafts.mockResolvedValueOnce([])
    expect((JSON.parse(await bareTool.execute({ action: "run_diagnostics" })) as { ok: boolean }).ok).toBe(true)

    // inspect_storage_stats（含已知域与未知域 risk='unknown'）
    hoisted.statAllDomains.mockResolvedValueOnce([
      { domainId: "caches", presentPaths: ["db"], totalBytes: 1024 },
      { domainId: "legacy-extra", presentPaths: ["old"], totalBytes: 12 },
    ])
    hoisted.listTrash.mockResolvedValueOnce([{ stamp: "2026-12-01", domainIds: ["caches"] }])
    const storageJson = JSON.parse(await tool.execute({ action: "inspect_storage_stats" })) as {
      domains: Array<{ domainId: string; risk: string }>
      trashCount: number
    }
    expect(storageJson.domains).toEqual([
      expect.objectContaining({ domainId: "caches", risk: "cache" }),
      expect.objectContaining({ domainId: "legacy-extra", risk: "unknown" }),
    ])
    expect(storageJson.trashCount).toBe(1)

    // clean_orphan_cache：非法域拦截、全 cache 清理成功、单域清理异常捕获
    expect(await tool.execute({ action: "clean_orphan_cache", domainId: "chapter-snapshots" })).toContain(
      '仅允许清理 risk="cache"',
    )

    hoisted.moveDomainToTrash.mockResolvedValueOnce(true)
    const cleanAll = JSON.parse(await tool.execute({ action: "clean_orphan_cache" })) as {
      cleaned: Array<{ domainId: string; moved: boolean }>
    }
    expect(cleanAll.cleaned).toEqual([{ domainId: "caches", moved: true }])

    hoisted.moveDomainToTrash.mockRejectedValueOnce(new Error("locked"))
    const cleanErr = JSON.parse(
      await tool.execute({ action: "clean_orphan_cache", domainId: "caches" }),
    ) as { cleaned: Array<{ domainId: string; moved: boolean; error?: string }> }
    expect(cleanErr.cleaned[0]).toEqual({ domainId: "caches", moved: false, error: "locked" })
  })

  it("inspect_model_routes / update_model_route / inspect_workflow_config / update_workflow_config", async () => {
    const setNovelConfig = vi.fn()
    const wikiState = makeWikiState({
      project: { id: "p1", name: "测试书", path: "/proj" },
      setNovelConfig,
    })
    registerWikiStore(wikiState)

    // persistNovelConfigPatch 触发 apply（包括路径匹配与切走项目两种分支）
    hoisted.persistNovelConfigPatch.mockImplementation(
      async (input: { patch: Partial<NovelConfig>; prev: NovelConfig; apply: (p: Partial<NovelConfig>) => void }) => {
        input.apply(input.patch)
        return { next: { ...input.prev, ...input.patch } }
      },
    )

    const tool = createMaintenanceOpsStudioTool("/proj")
    const routesWithStore = JSON.parse(await tool.execute({ action: "inspect_model_routes" })) as {
      activeProvider: string | null
      aiChatModel: string | null
      defaultLlmModel: string | null
      roleRoutes: Record<string, unknown>
    }
    expect(routesWithStore.activeProvider).toBe("openai")
    expect(routesWithStore.aiChatModel).toBe("claude-chat")
    expect(routesWithStore.defaultLlmModel).toBe("claude-default")
    expect(routesWithStore.roleRoutes.reviewModel).toBe("gpt-review")

    // update_model_route 错误参数与正常更新（含非字符串值、未知键与空字符串预览）
    expect(await tool.execute({ action: "update_model_route" })).toContain("必须提供 routePatch 对象")
    expect(
      await tool.execute({ action: "update_model_route", routePatch: { apiKey: "x", reviewModel: 123 } }),
    ).toContain("被拒绝字段：apiKey, reviewModel")
    expect(await tool.execute({ action: "update_model_route", routePatch: {} })).toContain("被拒绝字段：无")

    const emptyModelPreview = await tool.generatePreview?.({
      action: "update_model_route",
      routePatch: { reviewModel: "" },
    })
    expect(emptyModelPreview).toContain("reviewModel=(默认)")

    const routeUpd = JSON.parse(
      await tool.execute({
        action: "update_model_route",
        routePatch: { reviewModel: " claude-opus ", summaryModel: "", badKey: "x" },
      }),
    ) as { updatedRoutes: Record<string, string>; rejectedKeys: string[] }
    expect(routeUpd.updatedRoutes).toEqual({ reviewModel: "claude-opus", summaryModel: "" })
    expect(routeUpd.rejectedKeys).toEqual(["badKey"])
    expect(setNovelConfig).toHaveBeenCalledTimes(1)

    // 模拟异步持久化期间切换项目 -> apply 内守卫跳过 setNovelConfig
    hoisted.persistNovelConfigPatch.mockImplementationOnce(
      async (input: { patch: Partial<NovelConfig>; prev: NovelConfig; apply: (p: Partial<NovelConfig>) => void }) => {
        wikiState.project = { id: "p2", name: "新项目", path: "/proj-switched" }
        input.apply(input.patch)
        return { next: { ...input.prev, ...input.patch } }
      },
    )
    await tool.execute({ action: "update_model_route", routePatch: { plannerModel: "gpt-5" } })
    expect(setNovelConfig).toHaveBeenCalledTimes(1)

    // 无 store 且无 options.novelConfig：inspect_model_routes / inspect_workflow_config / update_workflow_config 全分支
    resetNovelHostPortsForTest()
    const noStoreTool = createMaintenanceOpsStudioTool("/proj")
    const emptyRoutes = JSON.parse(await noStoreTool.execute({ action: "inspect_model_routes" })) as {
      activeProvider: unknown
      roleRoutes: Record<string, unknown>
    }
    expect(emptyRoutes.activeProvider).toBeNull()
    expect(emptyRoutes.roleRoutes.reviewModel).toBeNull()

    const emptyWf = JSON.parse(await noStoreTool.execute({ action: "inspect_workflow_config" })) as {
      workflowConfig: Record<string, unknown>
    }
    expect(emptyWf.workflowConfig.autoPlanningEnabled).toBeNull()
    expect(emptyWf.workflowConfig.mainControlAutonomyMode).toBe("standard")

    // 有 novelConfig 时 inspect_workflow_config
    const withWfTool = createMaintenanceOpsStudioTool("/proj", {
      novelConfig: {
        ...DEFAULT_NOVEL_CONFIG,
        autoPlanningEnabled: true,
        mainControlAutonomyMode: "high_autonomy",
      },
    })
    const populatedWf = JSON.parse(await withWfTool.execute({ action: "inspect_workflow_config" })) as {
      workflowConfig: Record<string, unknown>
    }
    expect(populatedWf.workflowConfig.autoPlanningEnabled).toBe(true)
    expect(populatedWf.workflowConfig.mainControlAutonomyMode).toBe("high_autonomy")

    // update_workflow_config 缺参、空补丁、非法数字/未知键、合法布尔与枚举值（并命中无 store 的 noop apply）
    expect(await noStoreTool.execute({ action: "update_workflow_config" })).toContain(
      "必须提供 workflowPatch 对象",
    )
    expect(await noStoreTool.execute({ action: "update_workflow_config", workflowPatch: {} })).toContain(
      "被拒绝字段：无",
    )
    expect(
      await noStoreTool.execute({
        action: "update_workflow_config",
        workflowPatch: {
          unknownField: 1,
          mainControlMaxRounds: "12",
          chapterTargetChars: Number.POSITIVE_INFINITY,
          preWriteGateMode: 123,
        },
      }),
    ).toContain("被拒绝字段：unknownField, mainControlMaxRounds, chapterTargetChars, preWriteGateMode")

    const validWfOut = JSON.parse(
      await noStoreTool.execute({
        action: "update_workflow_config",
        workflowPatch: {
          autoPlanningEnabled: true,
          preWriteGateMode: "block",
          antiAiMode: "warn",
          reviewReasoningEffort: "high",
          routeShellMode: "route",
        },
      }),
    ) as { updatedConfig: Record<string, unknown>; rejectedKeys: string[] }
    expect(validWfOut.updatedConfig).toEqual({
      autoPlanningEnabled: true,
      preWriteGateMode: "block",
      antiAiMode: "warn",
      reviewReasoningEffort: "high",
      routeShellMode: "route",
    })
    expect(validWfOut.rejectedKeys).toEqual([])
  })

  it("inspect_mcp_servers / toggle_mcp_server 与预览/空路径/未知 action 边界", async () => {
    const mcpFixture: McpConfig = {
      servers: [
        {
          id: "srv-a",
          name: "Alpha",
          enabled: false,
          transport: "http",
          endpoint: "https://mcp.local/a",
        } as never,
        {
          id: "srv-b",
          name: "Beta",
          enabled: true,
          transport: "stdio",
          command: "node",
          env: {},
          tools: [{ name: "ping", description: "p", inputSchema: {} } as never],
        },
      ],
    }

    // loadMcpConfig 返回 null 时回退 wikiState.mcpConfig
    registerWikiStore(makeWikiState({ mcpConfig: mcpFixture }))
    hoisted.loadMcpConfig.mockResolvedValueOnce(null)
    const tool = createMaintenanceOpsStudioTool("/proj")
    const mcpFromStore = JSON.parse(await tool.execute({ action: "inspect_mcp_servers" })) as {
      serverCount: number
      servers: Array<{ id: string; enabled: boolean; hasEnv: boolean; toolCount: number }>
    }
    expect(mcpFromStore.serverCount).toBe(2)
    expect(mcpFromStore.servers[0]).toMatchObject({ id: "srv-a", enabled: false, hasEnv: false, toolCount: 0 })
    expect(mcpFromStore.servers[1]).toMatchObject({ id: "srv-b", enabled: true, hasEnv: false, toolCount: 1 })

    // 全部为空时返回 0
    resetNovelHostPortsForTest()
    hoisted.loadMcpConfig.mockRejectedValueOnce(new Error("io"))
    const mcpEmpty = JSON.parse(await tool.execute({ action: "inspect_mcp_servers" })) as { serverCount: number }
    expect(mcpEmpty.serverCount).toBe(0)

    // toggle_mcp_server：空 serverId / loadMcp 返回 null / 未找到 / 成功切换多服务列表 / 停用预览
    expect(await tool.execute({ action: "toggle_mcp_server", serverId: "   ", enabled: true })).toContain(
      "必须提供非空的 serverId",
    )
    hoisted.loadMcpConfig.mockResolvedValueOnce(null)
    expect(await tool.execute({ action: "toggle_mcp_server", serverId: "missing", enabled: true })).toBe(
      "错误：未找到 MCP 服务 missing。",
    )
    hoisted.loadMcpConfig.mockResolvedValueOnce(mcpFixture)
    hoisted.saveMcpConfig.mockResolvedValueOnce(undefined)
    const toggled = JSON.parse(
      await tool.execute({ action: "toggle_mcp_server", serverId: "srv-a", enabled: true }),
    ) as { ok: boolean; updated: boolean; changes: { serverId: string; enabled: boolean } }
    expect(toggled.ok).toBe(true)
    expect(toggled.changes).toEqual({ serverId: "srv-a", enabled: true })
    expect(hoisted.saveMcpConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        servers: [
          expect.objectContaining({ id: "srv-a", enabled: true }),
          expect.objectContaining({ id: "srv-b" }),
        ],
      }),
      "/proj",
    )
    expect(
      await tool.generatePreview?.({ action: "toggle_mcp_server", serverId: "srv-a", enabled: false }),
    ).toContain("停用")

    // previewNonBridgedMaintenanceOpsAction 各目标优先级与 confirm/auto 标签
    expect(await tool.generatePreview?.({ action: "inspect_mcp_servers", serverId: "srv-a" })).toBe(
      "【运维总管 · 自动执行】maintenance_ops_studio.inspect_mcp_servers (srv-a)",
    )
    expect(await tool.generatePreview?.({ action: "clean_orphan_cache", domainId: "caches" })).toBe(
      "【运维总管 · 需确认】maintenance_ops_studio.clean_orphan_cache (caches)",
    )
    expect(await tool.generatePreview?.({ action: "list_backups", zipPath: "a.zip" })).toBe(
      "【运维总管 · 自动执行】maintenance_ops_studio.list_backups (a.zip)",
    )
    expect(await tool.generatePreview?.({ action: "create_backup", reason: "nightly" })).toBe(
      "【运维总管 · 需确认】maintenance_ops_studio.create_backup (nightly)",
    )
    expect(await tool.generatePreview?.({ action: "inspect_workbench_overview" })).toBe(
      "【运维总管 · 自动执行】maintenance_ops_studio.inspect_workbench_overview",
    )
    expect(await tool.generatePreview?.({})).toBe(
      "【运维总管 · 需确认】maintenance_ops_studio.unknown",
    )

    // 空项目路径拒绝非豁免动作；支持未知/空 action 错误文案
    const emptyPathTool = createMaintenanceOpsStudioTool("   ")
    expect(await emptyPathTool.execute({ action: "inspect_workbench_overview" })).toBe(
      "错误：缺少项目路径（projectPath）。",
    )
    expect(await emptyPathTool.execute({ action: "list_steward_capabilities" })).toContain(
      "formal_draft_accept",
    )
    expect(await tool.execute({ action: "not_a_real_action" })).toBe(
      "错误：maintenance_ops_studio 不支持的 action「not_a_real_action」。",
    )
    expect(await tool.execute({})).toBe("错误：maintenance_ops_studio 不支持的 action「(空)」。")
  })
})

describe("main-control-steward-ops-bridge 直调桥接全分支", () => {
  it("isBridgedMaintenanceOpsAction 与 isSafeTrashStamp 覆盖全边界条件", () => {
    expect(isBridgedMaintenanceOpsAction("export_book")).toBe(true)
    expect(isBridgedMaintenanceOpsAction("project_open")).toBe(true)
    expect(isBridgedMaintenanceOpsAction("list_backups")).toBe(false)

    expect(isSafeTrashStamp("2026-12-12_10-00-00.bak")).toBe(true)
    expect(isSafeTrashStamp(123)).toBe(false)
    expect(isSafeTrashStamp("")).toBe(false)
    expect(isSafeTrashStamp("a".repeat(129))).toBe(false)
    expect(isSafeTrashStamp(" 2026")).toBe(false)
    expect(isSafeTrashStamp("bad\x07stamp")).toBe(false)
    expect(isSafeTrashStamp("bad:stamp")).toBe(false)
    expect(isSafeTrashStamp("%2e%2e")).toBe(false)
    expect(isSafeTrashStamp("a..b")).toBe(false)
    expect(isSafeTrashStamp(".hidden")).toBe(false)
    expect(isSafeTrashStamp("trail.")).toBe(false)
    expect(isSafeTrashStamp("dir/sub")).toBe(false)
  })

  it("覆盖 export_book 空路径、project_open / project_switch、restore_trash_domain 成功/未找到/失败与未知动作", async () => {
    // export_book 空路径
    await expect(previewBridgedMaintenanceOpsAction("", "export_book", {}, {})).rejects.toThrow(
      "缺少项目路径",
    )
    expect(await executeBridgedMaintenanceOpsAction("", "export_book", {}, {})).toContain(
      "缺少项目路径",
    )

    // project_open & project_switch 预览与执行（含 opt-in 开关）
    const openProject = vi.fn(async (path: string) => ({ id: "p-open", name: "OldBook", path }))
    const activateProject = vi.fn(async ({ project, mode }: { project: { path: string }; mode: string }) => ({
      activated: true,
      mode,
      projectPath: project.path,
    }))
    const projectOpts = {
      enableProjectLifecycleTools: true,
      projectToolsDeps: {
        getTrustedWorkspaceRoots: async () => ["D:/TrustedBooks"],
        openProject: openProject as never,
        activateProject: activateProject as never,
      },
    }
    const openPreview = await previewBridgedMaintenanceOpsAction(
      "/proj",
      "project_open",
      { path: "D:/TrustedBooks/OldBook" },
      projectOpts,
    )
    expect(openPreview).toContain("D:/TrustedBooks/OldBook")
    const switchPreview = await previewBridgedMaintenanceOpsAction(
      "/proj",
      "project_switch",
      { path: "D:/TrustedBooks/OldBook" },
      projectOpts,
    )
    expect(switchPreview).toContain("D:/TrustedBooks/OldBook")

    const openRes = await executeBridgedMaintenanceOpsAction(
      "/proj",
      "project_open",
      { path: "D:/TrustedBooks/OldBook" },
      projectOpts,
    )
    expect(openRes).toContain('"confirmed":true')
    const switchRes = await executeBridgedMaintenanceOpsAction(
      "/proj",
      "project_switch",
      { path: "D:/TrustedBooks/OldBook" },
      projectOpts,
    )
    expect(switchRes).toContain('"confirmed":true')
    expect(openProject).toHaveBeenCalledTimes(2)

    // restore_trash_domain：预览成功、空 domainId、未找到、恢复成功与恢复抛错
    const trashPreview = await previewBridgedMaintenanceOpsAction(
      "/proj",
      "restore_trash_domain",
      { stamp: "2026-12-12_12-00-00", domainId: "caches" },
      {},
    )
    expect(trashPreview).toContain("2026-12-12_12-00-00")
    expect(trashPreview).toContain("caches")

    await expect(
      previewBridgedMaintenanceOpsAction(
        "/proj",
        "restore_trash_domain",
        { stamp: "2026-12-12_12-00-00", domainId: 99 },
        {},
      ),
    ).rejects.toThrow("未知数据域「(空)」")

    hoisted.listTrash.mockResolvedValueOnce([{ stamp: "other", domainIds: ["caches"] }])
    expect(
      await executeBridgedMaintenanceOpsAction(
        "/proj",
        "restore_trash_domain",
        { stamp: "2026-12-12_12-00-00", domainId: "caches" },
        {},
      ),
    ).toContain("回收站中未找到批次")

    const bumpDataVersion = vi.fn()
    hoisted.listTrash.mockResolvedValueOnce([{ stamp: "2026-12-12_12-00-00", domainIds: ["caches"] }])
    hoisted.restoreDomainFromTrash.mockResolvedValueOnce(undefined)
    const restoredOut = JSON.parse(
      await executeBridgedMaintenanceOpsAction(
        "/proj",
        "restore_trash_domain",
        { stamp: "2026-12-12_12-00-00", domainId: "caches" },
        { bumpDataVersion },
      ),
    ) as { ok: boolean; restored: boolean; stamp: string; domainId: string }
    expect(restoredOut).toMatchObject({
      ok: true,
      restored: true,
      stamp: "2026-12-12_12-00-00",
      domainId: "caches",
    })
    expect(bumpDataVersion).toHaveBeenCalledTimes(1)

    hoisted.listTrash.mockResolvedValueOnce([{ stamp: "2026-12-12_12-00-00", domainIds: ["caches"] }])
    hoisted.restoreDomainFromTrash.mockRejectedValueOnce(new Error("restore disk err"))
    expect(
      await executeBridgedMaintenanceOpsAction(
        "/proj",
        "restore_trash_domain",
        { stamp: "2026-12-12_12-00-00", domainId: "caches" },
        {},
      ),
    ).toContain("错误：restore_trash_domain 执行失败 - restore disk err")

    // 未知桥接动作
    await expect(previewBridgedMaintenanceOpsAction("/proj", "unknown_bridge", {}, {})).rejects.toThrow(
      "未知桥接运维动作",
    )
    expect(await executeBridgedMaintenanceOpsAction("/proj", "unknown_bridge", {}, {})).toBe(
      "错误：未知桥接运维动作「unknown_bridge」。",
    )
  })

  it("桥接底层工具缺少 generatePreview 或未注册时分别降级兜底与抛出明确错误", async () => {
    const bareTool = (name: string): Tool => ({
      name,
      description: name,
      category: "action",
      permission: "confirm",
      parameters: {},
      execute: async () => "ok",
    })

    // 缺 generatePreview 的降级文案
    hoisted.closureToolsOverride = () => [bareTool("export_book")]
    expect(await previewBridgedMaintenanceOpsAction("/proj", "export_book", {}, {})).toBe(
      "即将导出书稿（需确认）",
    )
    hoisted.closureToolsOverride = () => []
    await expect(previewBridgedMaintenanceOpsAction("/proj", "export_book", {}, {})).rejects.toThrow(
      "内部桥接工具 export_book 未注册",
    )
    hoisted.closureToolsOverride = null

    hoisted.projectToolsOverride = () => [bareTool("project_open")]
    expect(
      await previewBridgedMaintenanceOpsAction(
        "/proj",
        "project_open",
        { path: "/p" },
        { enableProjectLifecycleTools: true },
      ),
    ).toBe("即将执行 project_open（需用户确认）")
    hoisted.projectToolsOverride = null

    hoisted.antigravityToolsOverride = () => [bareTool("delegate_antigravity_subagent")]
    expect(
      await previewBridgedMaintenanceOpsAction(
        "/proj",
        "delegate_antigravity_subagent",
        { task: "t" },
        { enableAntigravitySubagentTool: true },
      ),
    ).toBe("即将委派受控 Antigravity 子智能体（需用户确认）")
    hoisted.antigravityToolsOverride = null
  })
})

describe("main-control-steward-policy / registry / job-hub 深度边界覆盖", () => {
  it("policy：覆盖已有 resolvePermission、非 confirm 非 write、redactSecretFields 深度/原始值、stewardCatchFallback 与 tryStewardBumpDataVersion", async () => {
    const preResolved: Tool = {
      name: "write_chapter",
      description: "custom",
      category: "write",
      permission: "confirm",
      parameters: {},
      resolvePermission: () => "confirm",
      execute: async () => "ok",
    }
    expect(applyAutonomyModeToTool(preResolved, "high_autonomy")).toBe(preResolved)

    const autoRead: Tool = {
      name: "write_chapter",
      description: "read",
      category: "read",
      permission: "auto",
      parameters: {},
      execute: async () => "ok",
    }
    expect(applyAutonomyModeToTool(autoRead, "high_autonomy")).toBe(autoRead)

    const autoWrite: Tool = {
      name: "director_upsert_world",
      description: "write",
      category: "write",
      permission: "auto",
      parameters: {},
      execute: async () => "ok",
    }
    const wrapped = applyAutonomyModeToTool(autoWrite, "high_autonomy")
    expect(wrapped.resolvePermission?.({ mode: 123 })).toBe("auto")

    // redactSecretFields 原始值、null/undefined、深层 string/number、非字符串敏感字段
    expect(redactSecretFields(null)).toBeNull()
    expect(redactSecretFields(undefined)).toBeUndefined()
    expect(redactSecretFields(42)).toBe(42)
    expect(redactSecretFields({ apiKey: "   ", token: 123, secret: null })).toEqual({
      apiKey: "",
      token: 123,
      secret: null,
    })
    let deepStr: unknown = "secret-leaf"
    let deepNum: unknown = 99
    for (let i = 0; i < 9; i += 1) {
      deepStr = { nest: deepStr }
      deepNum = { nest: deepNum }
    }
    expect(JSON.stringify(redactSecretFields(deepStr))).toContain("[REDACTED_MAX_DEPTH]")
    expect(JSON.stringify(redactSecretFields(deepNum))).toContain("99")

    // stewardCatchFallback
    expect(await stewardCatchFallback("test", "ok", Promise.resolve("val"), "fb")).toBe("val")
    expect(await stewardCatchFallback("test", "fail", Promise.reject(new Error("boom")), "fb")).toBe("fb")

    // tryStewardBumpDataVersion：显式回调、host-port 注册、host-port 未注册与回调抛错
    const customBump = vi.fn()
    tryStewardBumpDataVersion("test", customBump)
    expect(customBump).toHaveBeenCalledTimes(1)

    tryStewardBumpDataVersion("test", () => {
      throw new Error("bump err")
    })

    const portBump = vi.fn()
    registerWikiStore(makeWikiState({ bumpDataVersion: portBump }))
    tryStewardBumpDataVersion("test")
    expect(portBump).toHaveBeenCalledTimes(1)

    resetNovelHostPortsForTest()
    expect(() => tryStewardBumpDataVersion("test")).not.toThrow()
  })

  it("registry：覆盖默认 wikiStore 端口、activeView 缺省与非法、open_file 全分支与异常捕获", async () => {
    const setActiveView = vi.fn()
    const setSelectedFile = vi.fn()
    registerWikiStore(
      makeWikiState({
        project: null,
        activeView: undefined,
        selectedFile: null,
        setActiveView,
        setSelectedFile,
      }),
    )

    const portTool = createUiNavigateTool("/proj")
    const curDefault = JSON.parse(await portTool.execute({ action: "get_current_view" })) as {
      activeView: string
      projectPath: string
    }
    expect(curDefault.activeView).toBe("mainControl")
    expect(curDefault.projectPath).toBe("/proj")

    // list_views 不传 domain -> 返回全部视图
    const allViews = JSON.parse(await portTool.execute({ action: "list_views" })) as { totalViews: number }
    expect(allViews.totalViews).toBeGreaterThanOrEqual(38)

    // open_view 缺 view
    expect(await portTool.execute({ action: "open_view" })).toContain("未知视图「(空)」")

    // open_file：空 filePath / 绝对 Unix 路径 / 根目录自身 / 未传 view 默认 wiki / 有效非 wiki view
    expect(await portTool.execute({ action: "open_file" })).toContain("需要非空的 filePath")

    const unixOpen = JSON.parse(
      await portTool.execute({ action: "open_file", filePath: "/proj/wiki/ch1.md" }),
    ) as { activeView: string; selectedFile: string }
    expect(unixOpen.activeView).toBe("wiki")
    expect(unixOpen.selectedFile).toBe("/proj/wiki/ch1.md")

    const rootSelfOpen = JSON.parse(
      await portTool.execute({ action: "open_file", filePath: ".", view: "reviewCenter" }),
    ) as { activeView: string; selectedFile: string }
    expect(rootSelfOpen.activeView).toBe("reviewCenter")
    expect(rootSelfOpen.selectedFile).toBe("/proj")

    const winOpen = JSON.parse(
      await createUiNavigateTool("C:/books/demo", {
        getState: () => ({
          project: { path: "C:/books/demo" },
          activeView: "invalidView" as AppActiveView,
          selectedFile: null,
          setActiveView,
          setSelectedFile,
          bumpDataVersion: vi.fn(),
        }),
      }).execute({ action: "open_file", filePath: "C:\\books\\demo\\wiki\\a.md", view: "invalidView" }),
    ) as { activeView: string }
    expect(winOpen.activeView).toBe("wiki")

    // activeView 非法时 get_current_view capability 为 undefined
    const invalidActiveTool = createUiNavigateTool("/proj", {
      getState: () => ({
        project: { path: "/proj" },
        activeView: "bogusView" as AppActiveView,
        selectedFile: null,
        setActiveView,
        setSelectedFile,
        bumpDataVersion: vi.fn(),
      }),
    })
    const invalidActiveRes = JSON.parse(await invalidActiveTool.execute({ action: "get_current_view" })) as {
      capability?: unknown
    }
    expect(invalidActiveRes.capability).toBeUndefined()

    // open_file 无有效项目根目录
    const emptyRootTool = createUiNavigateTool("", {
      getState: () => ({
        project: null,
        activeView: "mainControl",
        selectedFile: null,
        setActiveView,
        setSelectedFile,
        bumpDataVersion: vi.fn(),
      }),
    })
    expect(await emptyRootTool.execute({ action: "open_file", filePath: "a.md" })).toContain(
      "未打开有效项目目录",
    )

    // 不支持的 action（非空与空）与执行异常捕获
    expect(await portTool.execute({ action: "fly_away" })).toContain("不支持的 action「fly_away」")
    expect(await portTool.execute({})).toContain("不支持的 action「(空)」")

    resetNovelHostPortsForTest()
    expect(await portTool.execute({ action: "get_current_view" })).toContain("错误：ui_navigate 执行失败")
  })

  it("job-hub：覆盖异常监听器、全字段进度更新、无上限/全运行淘汰、取消/重置竞态与全局项目重置回调", async () => {
    const goodListener = vi.fn()
    const unsubBad = subscribeStewardJobs(() => {
      throw new Error("listener boom")
    })
    const unsubGood = subscribeStewardJobs(goodListener)

    try {
      // 1. progressTotal 为 0 时完成保持 progressCurrent，updateProgress 覆盖全部字段与空补丁
      const zeroTotalJob = startStewardJob({
        kind: "book_analysis",
        projectPath: "/proj-a",
        title: "无总步数任务",
        progressTotal: -3,
        run: async ({ updateProgress }) => {
          updateProgress({})
          updateProgress({
            progressCurrent: 4,
            progressTotal: 0,
            progressLabel: "处理中",
            summary: "中间摘要",
          })
          return { summary: "最终完成" }
        },
      })
      await vi.waitFor(() => expect(getStewardJob(zeroTotalJob.id)?.status).toBe("done"))
      expect(getStewardJob(zeroTotalJob.id)?.progressCurrent).toBe(4)
      expect(goodListener).toHaveBeenCalled()

      // 不存在 jobId 查询与取消；已完成作业重复取消不改状态
      expect(getStewardJob("nonexistent")).toBeNull()
      expect(cancelStewardJob("nonexistent")).toBeNull()
      expect(cancelStewardJob(zeroTotalJob.id)?.status).toBe("done")

      // listStewardJobs 无 projectPath 跨项目列出
      const jobB = startStewardJob({
        kind: "story_simulation",
        projectPath: "/proj-b",
        title: "项目 B 任务",
        run: async () => ({ summary: "b-ok" }),
      })
      await vi.waitFor(() => expect(getStewardJob(jobB.id)?.status).toBe("done"))
      expect(listStewardJobs().length).toBeGreaterThanOrEqual(2)

      // 2. 取消后 updateProgress 为空操作，且取消后抛错不改写状态
      let rejectCancelled!: (err: Error) => void
      let capturedUpdate!: (patch: { progressCurrent?: number }) => void
      const cancelRejectJob = startStewardJob({
        kind: "snapshot_scan",
        projectPath: "/proj-a",
        title: "取消后抛错",
        run: async ({ updateProgress }) => {
          capturedUpdate = updateProgress
          await new Promise<void>((_resolve, reject) => {
            rejectCancelled = reject
          })
          return { summary: "never" }
        },
      })
      await vi.waitFor(() => expect(typeof capturedUpdate).toBe("function"))
      cancelStewardJob(cancelRejectJob.id)
      capturedUpdate({ progressCurrent: 99 })
      rejectCancelled(new Error("aborted later"))
      await Promise.resolve()
      await Promise.resolve()
      expect(getStewardJob(cancelRejectJob.id)?.status).toBe("cancelled")

      // 3. resetStewardJobs(projectPath) 按项目定向清空，同时让被 abort 的运行中任务分别 resolve 与 reject
      let resolveResetJob!: () => void
      let rejectResetJob!: (err: Error) => void
      startStewardJob({
        kind: "book_optimization",
        projectPath: "/proj-reset",
        title: "重置后 resolve",
        run: async () => {
          await new Promise<void>((resolve) => {
            resolveResetJob = resolve
          })
          return { summary: "after reset" }
        },
      })
      startStewardJob({
        kind: "book_optimization",
        projectPath: "/proj-reset",
        title: "重置后 reject",
        run: async () => {
          await new Promise<void>((_resolve, reject) => {
            rejectResetJob = reject
          })
          return { summary: "never" }
        },
      })
      await vi.waitFor(() => {
        expect(typeof resolveResetJob).toBe("function")
        expect(typeof rejectResetJob).toBe("function")
      })

      resetStewardJobs("/proj-reset")
      expect(listStewardJobs("/proj-reset")).toHaveLength(0)
      expect(listStewardJobs("/proj-b")).toHaveLength(1)

      // 释放被 reset 中止的两个任务，覆盖 .then/.catch 中 controller.signal.aborted 分支
      resolveResetJob()
      rejectResetJob(new Error("aborted by reset"))
      await Promise.resolve()
      await Promise.resolve()

      // 4. 超过 30 条全部 running 时 pruneOverflowJobs 不淘汰运行中任务，随后经项目重置注册表清空
      const releases: Array<() => void> = []
      for (let i = 0; i < 31; i += 1) {
        startStewardJob({
          kind: "book_analysis",
          projectPath: "/proj-overflow",
          title: `运行中 ${i}`,
          run: async () => {
            await new Promise<void>((resolve) => {
              releases.push(resolve)
            })
            return { summary: "done" }
          },
        })
      }
      expect(listStewardJobs("/proj-overflow")).toHaveLength(31)

      runRegisteredProjectResetCallbacks()
      expect(listStewardJobs()).toHaveLength(0)
      for (const rel of releases) rel()
      await Promise.resolve()

      // 空表调用 resetStewardJobs 不触发通知
      const callsBefore = goodListener.mock.calls.length
      resetStewardJobs()
      expect(goodListener.mock.calls.length).toBe(callsBefore)
    } finally {
      unsubBad()
      unsubGood()
    }
  })
})
