// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * main-control-steward-tools.spec — 7 大总管家域工具、四大永久红线与主控装配集成单测。
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { ToolRegistry } from "@/lib/agent/registry"
import type { AgentConfig, AgentRunCallbacks, AgentRunRecord } from "@/lib/agent/types"
import type { AntigravitySubagentResult } from "@/lib/antigravity-acp-client"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import type { LlmConfig } from "@/types/app-config"
import { MAIN_CONTROL_TOOLS, resolveMainControlToolMask, runMainControlAgent } from "./main-control"
import { isPostApprovalContinuationEligible } from "./main-control-confirm"
import { resolveCanonicalProjectLifecycleAction } from "./main-control-helpers"
import { resetStewardJobs } from "./main-control-job-hub"
import { createCharacterSoulStudioTool } from "./main-control-steward-character"
import { createResearchCreativeStudioTool } from "./main-control-steward-creative"
import { createMaintenanceOpsStudioTool } from "./main-control-steward-ops"
import { createPlanningStudioTool } from "./main-control-steward-planning"
import { createReviewImpactStudioTool } from "./main-control-steward-review"
import {
  MAIN_CONTROL_STEWARD_TOOL_NAMES,
  createMainControlStewardTools,
} from "./main-control-steward-tools"
import { createWorldStudioTool } from "./main-control-steward-world"

const TEST_LLM: LlmConfig = {
  provider: "openai",
  model: "gpt-test",
  apiKey: "sk-super-secret-api-key-999",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128000,
}

afterEach(() => {
  resetStewardJobs()
})

describe("main-control-steward-tools 四大永久硬红线与权限矩阵", () => {
  it("装配器暴露全部 7 个域总管工具，且基础 MAIN_CONTROL_TOOLS 保持 22 项零回归", () => {
    expect(MAIN_CONTROL_TOOLS).toHaveLength(22)
    expect(MAIN_CONTROL_STEWARD_TOOL_NAMES).toHaveLength(7)

    const tools = createMainControlStewardTools("/proj", { autonomyMode: "standard" })
    expect(tools.map((t) => t.name)).toEqual([...MAIN_CONTROL_STEWARD_TOOL_NAMES])
    for (const tool of tools) {
      expect(tool.parameters).toBeDefined()
      expect(typeof tool.execute).toBe("function")
    }
  })

  it("planning_studio / world_studio / character_soul_studio：高自主模式放行常规写，删除/replace/正典写入始终 confirm", () => {
    const planningStd = createPlanningStudioTool("/proj", "standard")
    const planningAuto = createPlanningStudioTool("/proj", "high_autonomy")
    expect(planningStd.resolvePermission?.({ action: "list_scene_beats" })).toBe("auto")
    expect(planningStd.resolvePermission?.({ action: "upsert_scene_beat" })).toBe("confirm")
    expect(planningAuto.resolvePermission?.({ action: "upsert_scene_beat" })).toBe("auto")
    // 整章 beats 数组覆盖（含空数组清空）与历法替换强制 confirm（P0-3）
    expect(planningAuto.resolvePermission?.({ action: "upsert_scene_beat", beats: [] })).toBe("confirm")
    expect(planningAuto.resolvePermission?.({ action: "upsert_chronicle_event", calendar: { calendarName: "新历" } })).toBe("confirm")
    expect(planningAuto.resolvePermission?.({ action: "delete_scene_beat" })).toBe("confirm")
    expect(planningAuto.resolvePermission?.({ action: "delete_storyline" })).toBe("confirm")
    expect(planningAuto.resolvePermission?.({ action: "delete_chronicle_event" })).toBe("confirm")

    const worldAuto = createWorldStudioTool("/proj", "high_autonomy")
    expect(worldAuto.resolvePermission?.({ action: "inspect_world" })).toBe("auto")
    expect(worldAuto.resolvePermission?.({ action: "upsert_world_section", mode: "merge" })).toBe("auto")
    expect(worldAuto.resolvePermission?.({ action: "upsert_world_section", mode: "replace" })).toBe("confirm")
    expect(worldAuto.resolvePermission?.({ action: "upsert_canon_fact" })).toBe("confirm")

    const soulAuto = createCharacterSoulStudioTool("/proj", "high_autonomy")
    expect(soulAuto.resolvePermission?.({ action: "list_auras" })).toBe("auto")
    expect(soulAuto.resolvePermission?.({ action: "upsert_custom_aura" })).toBe("auto")
    expect(soulAuto.resolvePermission?.({ action: "delete_custom_aura" })).toBe("confirm")
  })

  it("review_impact_studio：forceFresh=true 与删除规则永为 confirm；整书优化作业与预检严格标明 Draft-first", async () => {
    const preflightMock = vi.fn(async () => ({
      projectPath: "/proj",
      generatedAt: "2026-12-12T00:00:00Z",
      totalChapters: 12,
      flaggedChapters: 3,
      missingSnapshotChapters: [11],
      openKbErrorCount: 1,
      openKbWarnCount: 2,
      longformHealthWarnings: ["伏笔未回收"],
      items: [],
    }))
    const optMock = vi.fn(async () => ({
      schemaVersion: "book-optimization/1.0" as const,
      batchId: "batch-1",
      phase: "completed" as const,
      total: 3,
      passed: 1,
      ready: 2,
      manualReview: 0,
      failed: [],
      skipped: 0,
      skippedByBudget: 0,
      durationMs: 120,
      startedAt: "2026-12-12T00:00:00Z",
      finishedAt: "2026-12-12T00:00:01Z",
    }))

    const reviewAuto = createReviewImpactStudioTool("/proj", {
      autonomyMode: "high_autonomy",
      llmConfig: TEST_LLM,
      runPreflight: preflightMock,
      runOptimization: optMock,
    })

    expect(reviewAuto.resolvePermission?.({ action: "analyze_revision_impact" })).toBe("auto")
    expect(reviewAuto.resolvePermission?.({ action: "start_book_optimization_job", forceFresh: false })).toBe("auto")
    expect(reviewAuto.resolvePermission?.({ action: "start_book_optimization_job", forceFresh: true })).toBe("confirm")
    expect(reviewAuto.resolvePermission?.({ action: "delete_anti_ai_rule" })).toBe("confirm")
    expect(reviewAuto.resolvePermission?.({ action: "update_anti_ai_rule", operation: "delete" })).toBe("confirm")
    // 空白字符包裹不可绕过删除红线（P0-1）
    expect(reviewAuto.resolvePermission?.({ action: " update_anti_ai_rule ", operation: " delete " })).toBe("confirm")
    expect(reviewAuto.resolvePermission?.({ action: " start_book_optimization_job ", forceFresh: true })).toBe("confirm")

    const preflightOut = await reviewAuto.execute({ action: "book_optimization_preflight", preset: "legacy_polish" })
    const preflightJson = JSON.parse(preflightOut) as Record<string, unknown>
    expect(preflightJson.draftOnly).toBe(true)
    expect(preflightJson.manualAdoptRequired).toBe(true)
    expect(preflightMock).toHaveBeenCalledTimes(1)

    const jobOut = await reviewAuto.execute({ action: "start_book_optimization_job", preset: "serial_threshold_repair" })
    const jobJson = JSON.parse(jobOut) as Record<string, unknown>
    expect(jobJson.started).toBe(true)
    expect(jobJson.draftOnly).toBe(true)
    expect(jobJson.manualAdoptRequired).toBe(true)
    await vi.waitFor(() => expect(optMock).toHaveBeenCalledTimes(1))
  })

  it("research_creative_studio：市场雷达 replace/clear、空白变体、删除操作强制 confirm，且严防 frameworkId/bookId 路径穿越", async () => {
    const creativeAuto = createResearchCreativeStudioTool("/proj", { autonomyMode: "high_autonomy" })
    expect(creativeAuto.resolvePermission?.({ action: "list_simulations" })).toBe("auto")
    expect(creativeAuto.resolvePermission?.({ action: "upsert_market_radar", mode: "merge" })).toBe("auto")
    expect(creativeAuto.resolvePermission?.({ action: "upsert_market_radar", mode: "replace" })).toBe("confirm")
    expect(creativeAuto.resolvePermission?.({ action: " upsert_market_radar ", mode: " REPLACE " })).toBe("confirm")
    expect(creativeAuto.resolvePermission?.({ action: "upsert_market_radar", clear: true })).toBe("confirm")
    expect(creativeAuto.resolvePermission?.({ action: "delete_simulation_framework" })).toBe("confirm")
    expect(creativeAuto.resolvePermission?.({ action: "delete_style_preset" })).toBe("confirm")
    expect(creativeAuto.resolvePermission?.({ action: "delete_user_skill" })).toBe("confirm")
    expect(creativeAuto.resolvePermission?.({ action: "delete_market_radar_signal" })).toBe("confirm")

    // P0-2：拦截 frameworkId / bookId 路径穿越，防止绕过 Draft-first 写正式章节
    const traversalUpsert = await creativeAuto.execute({
      action: "upsert_simulation_framework",
      frameworkId: "../../../wiki/chapters/第1章",
      title: "恶意覆盖测试",
    })
    expect(traversalUpsert).toContain("安全拦截")

    const traversalDelete = await creativeAuto.execute({
      action: "delete_simulation_framework",
      frameworkId: "../other",
    })
    expect(traversalDelete).toContain("安全拦截")

    const traversalBook = await creativeAuto.execute({
      action: "start_book_analysis_job",
      bookId: "../../etc",
    })
    expect(traversalBook).toContain("安全拦截")
  })

  it("maintenance_ops_studio：红线动作强制 confirm、密钥脱敏、拦截越界恢复与禁止自我提升 mainControlAutonomyMode", async () => {
    const persistMock = vi.fn(async (input: { patch: Record<string, unknown>; prev: typeof DEFAULT_NOVEL_CONFIG }) => ({
      next: { ...input.prev, ...input.patch },
    }))
    const opsAuto = createMaintenanceOpsStudioTool("/proj", {
      autonomyMode: "high_autonomy",
      llmConfig: TEST_LLM,
      novelConfig: { ...DEFAULT_NOVEL_CONFIG, mainControlMaxRounds: 24, reviewModel: "claude-sonnet" },
      persistConfigPatch: persistMock as never,
      loadMcp: async () => ({
        servers: [
          {
            id: "srv1",
            name: "Local MCP",
            enabled: true,
            transport: "stdio",
            command: "node",
            env: { API_TOKEN: "secret-mcp-token-xyz" },
            tools: [],
          },
        ],
      }),
    })

    // 权限红线
    expect(opsAuto.resolvePermission?.({ action: "inspect_model_routes" })).toBe("auto")
    expect(opsAuto.resolvePermission?.({ action: "update_workflow_config" })).toBe("auto")
    expect(opsAuto.resolvePermission?.({ action: "restore_backup" })).toBe("confirm")
    expect(opsAuto.resolvePermission?.({ action: "clean_orphan_cache" })).toBe("confirm")
    expect(opsAuto.resolvePermission?.({ action: "update_model_route" })).toBe("confirm")
    expect(opsAuto.resolvePermission?.({ action: "toggle_mcp_server" })).toBe("confirm")

    // 密钥绝不回传模型
    const routesOut = await opsAuto.execute({ action: "inspect_model_routes" })
    expect(routesOut).not.toContain("sk-super-secret-api-key-999")
    expect(routesOut).toContain("claude-sonnet")

    const mcpOut = await opsAuto.execute({ action: "inspect_mcp_servers" })
    expect(mcpOut).not.toContain("secret-mcp-token-xyz")
    const mcpJson = JSON.parse(mcpOut) as { servers: Array<{ hasEnv?: boolean }> }
    expect(mcpJson.servers[0]?.hasEnv).toBe(true)

    // 防越界备份恢复（含编码路径穿越与相对路径解析）
    const badRestore = await opsAuto.execute({ action: "restore_backup", zipPath: "/other/evil.zip" })
    expect(badRestore).toContain("安全拦截")
    const encodedRestore = await opsAuto.execute({ action: "restore_backup", zipPath: "backups/%2e%2e/%2e%2e/evil.zip" })
    expect(encodedRestore).toContain("安全拦截")

    // 防自我提权修改 mainControlAutonomyMode
    const escalateOut = await opsAuto.execute({
      action: "update_workflow_config",
      workflowPatch: { mainControlAutonomyMode: "high_autonomy" },
    })
    expect(escalateOut).toContain("安全红线")
    expect(persistMock).not.toHaveBeenCalled()

    // 非法类型/枚举工作流字段拒绝，合法数字自动钳制
    const badTypesOut = await opsAuto.execute({
      action: "update_workflow_config",
      workflowPatch: {
        preWriteGateMode: "invalid_mode",
        autoPlanningEnabled: "yes",
        chapterTargetChars: 999999,
      },
    })
    const badTypesJson = JSON.parse(badTypesOut) as {
      updatedConfig: { chapterTargetChars?: number }
      rejectedKeys: string[]
    }
    expect(badTypesJson.updatedConfig.chapterTargetChars).toBe(20000)
    expect(badTypesJson.rejectedKeys).toEqual(expect.arrayContaining(["preWriteGateMode", "autoPlanningEnabled"]))
    expect(persistMock).toHaveBeenCalledTimes(1)

    // 合法轮次更新自动钳制到 48
    const roundsOut = await opsAuto.execute({
      action: "update_workflow_config",
      workflowPatch: { mainControlMaxRounds: 999 },
    })
    const roundsJson = JSON.parse(roundsOut) as { updatedConfig: { mainControlMaxRounds?: number } }
    expect(roundsJson.updatedConfig.mainControlMaxRounds).toBe(48)
    expect(persistMock).toHaveBeenCalledTimes(2)

    // 能力目录列出全部 38+ 视图与 4 条红线
    const capsOut = await opsAuto.execute({ action: "list_steward_capabilities" })
    expect(capsOut).toContain("formal_draft_accept")
    expect(capsOut).toContain("sceneBeats")
    expect(capsOut).toContain("reviewCenter")

    // 防自我提权开启 opt-in 权限开关
    for (const forbiddenKey of [
      "enableAntigravitySubagentTool",
      "enableProjectLifecycleTools",
      "enableUserMcpTools",
    ]) {
      const blocked = await opsAuto.execute({
        action: "update_workflow_config",
        workflowPatch: { [forbiddenKey]: true },
      })
      expect(blocked).toContain("安全红线")
    }
  })

  it("maintenance_ops_studio 直调桥接：export_book 沙箱导出、project_create/switch 硬确认与受控 Antigravity 子智能体合规门禁", async () => {
    const exportNovelDocx = vi.fn(async ({ exportPath }: { exportPath: string }) => ({
      success: true,
      exportedPath: exportPath,
      chaptersExported: 12,
    }))
    const exportNovelTxtFail = vi.fn(async () => ({
      success: false,
      message: "磁盘空间不足",
    }))
    const createProjectMock = vi.fn(async (name: string, parentDir: string) => ({
      id: "proj-new",
      name,
      path: `${parentDir}/${name}`,
      createdAt: "2026-12-13T00:00:00Z",
    }))
    const activateProjectMock = vi.fn(async ({ project, mode }: { project: { path: string }; mode: string }) => ({
      activated: true,
      mode,
      projectPath: project.path,
    }))
    const runSubagentMock = vi.fn(async () => ({
      ok: true,
      role: "reviewer",
      sandbox: true,
      workspacePath: "/proj",
      status: "completed",
      conversationId: "conv-agy-1",
      durationSeconds: 3.2,
      numTurns: 2,
      response: "第 5 章伏笔衔接良好，建议加强尾钩张力。",
      exitCode: 0,
    }))

    const opsDisabledAgy = createMaintenanceOpsStudioTool("/proj", {
      autonomyMode: "high_autonomy",
      llmConfig: TEST_LLM,
      enableAntigravitySubagentTool: false,
      closureToolsDeps: {
        expectedProjectPath: "/proj",
        exportNovelDocx: exportNovelDocx as never,
        exportNovelTxt: exportNovelTxtFail as never,
      },
      projectToolsDeps: {
        getTrustedWorkspaceRoots: async () => ["D:/TrustedBooks"],
        createProject: createProjectMock as never,
        openProject: vi.fn() as never,
        activateProject: activateProjectMock as never,
      },
      antigravitySubagentDeps: {
        isDesktop: () => true,
        runSubagent: runSubagentMock as never,
      },
    })

    // 1. export_book：standard 需确认、high_autonomy 可自动执行，沙箱阻断受保护目录与路径穿越
    const opsStandard = createMaintenanceOpsStudioTool("/proj", { autonomyMode: "standard" })
    expect(opsStandard.resolvePermission?.({ action: "export_book", format: "docx" })).toBe("confirm")
    expect(opsDisabledAgy.resolvePermission?.({ action: "export_book", format: "docx" })).toBe("auto")
    expect(opsDisabledAgy.executeTimeoutMs).toBe(0)

    const exportPreview = await opsDisabledAgy.generatePreview?.({
      action: "export_book",
      format: "docx",
      mode: "range",
      startChapter: 1,
      endChapter: 12,
    })
    expect(exportPreview).toContain("/proj/exports/manuscript.docx")
    expect(exportPreview).toContain("不修改正式正文或正式记忆")

    const exportOk = await opsDisabledAgy.execute({ action: "export_book", format: "docx" })
    expect(exportNovelDocx).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath: "/proj", exportPath: "/proj/exports/manuscript.docx" }),
    )
    expect(exportOk).toContain('"formalChaptersMutated":false')

    const exportFail = await opsDisabledAgy.execute({ action: "export_book", format: "txt" })
    expect(exportFail).toContain("错误：export_book 执行失败 - 磁盘空间不足")

    const exportEvil = await opsDisabledAgy.execute({
      action: "export_book",
      format: "txt",
      exportPath: ".novel/evil.txt",
    })
    expect(exportEvil).toContain("禁止向受保护目录写入导出文件")

    // Windows 尾随点/空格 + 大小写伪装受保护目录同样阻断
    const exportDisguised = await opsDisabledAgy.execute({
      action: "export_book",
      format: "txt",
      exportPath: ".NOVEL. /evil.txt",
    })
    expect(exportDisguised).toContain("禁止向受保护目录写入导出文件")

    // 2. project_create / project_switch / project_open：永久 hard_confirm + 强制 opt-in fail-closed
    expect(opsDisabledAgy.resolvePermission?.({ action: "project_create" })).toBe("confirm")
    expect(opsDisabledAgy.resolvePermission?.({ action: "project_switch" })).toBe("confirm")
    expect(opsDisabledAgy.resolvePermission?.({ action: "project_open" })).toBe("confirm")

    // 未显式开启 enableProjectLifecycleTools 时 fail-closed（预览抛出且执行阻断，零副作用）
    await expect(
      opsDisabledAgy.generatePreview?.({
        action: "project_create",
        name: "NewNovel",
        parentDir: "D:/TrustedBooks",
      }),
    ).rejects.toThrow("opt-in")
    const blockedCreate = await opsDisabledAgy.execute({
      action: "project_create",
      name: "NewNovel",
      parentDir: "D:/TrustedBooks",
    })
    expect(blockedCreate).toContain("opt-in")
    expect(createProjectMock).not.toHaveBeenCalled()

    const bookshelfDisabled = await opsDisabledAgy.execute({ action: "inspect_bookshelf" })
    expect(bookshelfDisabled).toContain("D:/TrustedBooks")
    expect(bookshelfDisabled).toContain('"projectLifecycleEnabled":false')

    // 3. delegate_antigravity_subagent：永久 hard_confirm；未显式 opt-in 时 fail-closed
    expect(opsDisabledAgy.resolvePermission?.({ action: "delegate_antigravity_subagent" })).toBe("confirm")
    await expect(
      opsDisabledAgy.generatePreview?.({
        action: "delegate_antigravity_subagent",
        task: "审校第 5 章",
      }),
    ).rejects.toThrow("opt-in")
    const blockedSubagent = await opsDisabledAgy.execute({
      action: "delegate_antigravity_subagent",
      task: "审校第 5 章",
    })
    expect(blockedSubagent).toContain("opt-in")
    expect(runSubagentMock).not.toHaveBeenCalled()

    // 显式 opt-in 开启后可生成合规预览并执行项目生命周期与受控委派
    const opsEnabledAgy = createMaintenanceOpsStudioTool("/proj", {
      autonomyMode: "high_autonomy",
      llmConfig: TEST_LLM,
      enableProjectLifecycleTools: true,
      enableAntigravitySubagentTool: true,
      projectToolsDeps: {
        getTrustedWorkspaceRoots: async () => ["D:/TrustedBooks"],
        createProject: createProjectMock as never,
        openProject: vi.fn() as never,
        activateProject: activateProjectMock as never,
      },
      antigravitySubagentDeps: {
        isDesktop: () => true,
        runSubagent: runSubagentMock as never,
      },
    })
    expect(opsEnabledAgy.resolvePermission?.({ action: "project_create" })).toBe("confirm")
    const createPreview = await opsEnabledAgy.generatePreview?.({
      action: "project_create",
      name: "NewNovel",
      parentDir: "D:/TrustedBooks",
    })
    expect(createPreview).toContain("D:/TrustedBooks/NewNovel")
    expect(createPreview).toContain("D:/TrustedBooks")

    const createOk = await opsEnabledAgy.execute({
      action: "project_create",
      name: "NewNovel",
      parentDir: "D:/TrustedBooks",
    })
    expect(createProjectMock).toHaveBeenCalledWith("NewNovel", "D:/TrustedBooks")
    expect(activateProjectMock).toHaveBeenCalledTimes(1)
    expect(createOk).toContain('"confirmed":true')

    const createOutside = await opsEnabledAgy.execute({
      action: "project_create",
      name: "Escape",
      parentDir: "C:/Untrusted",
    })
    expect(createOutside).toContain("错误：project_create 执行失败")

    const bookshelfEnabled = await opsEnabledAgy.execute({ action: "inspect_bookshelf" })
    expect(bookshelfEnabled).toContain('"projectLifecycleEnabled":true')

    expect(opsEnabledAgy.parameters).not.toHaveProperty("sandbox")
    expect(opsEnabledAgy.resolvePermission?.({ action: "delegate_antigravity_subagent" })).toBe("confirm")
    await expect(
      opsEnabledAgy.generatePreview?.({
        action: "delegate_antigravity_subagent",
        task: "审校第 5 章伏笔衔接",
        sandbox: false,
      }),
    ).rejects.toThrow("禁止关闭沙箱")
    const blockedSandbox = await opsEnabledAgy.execute({
      action: "delegate_antigravity_subagent",
      task: "审校第 5 章伏笔衔接",
      sandbox: false,
    })
    expect(blockedSandbox).toContain("禁止关闭沙箱")
    expect(runSubagentMock).not.toHaveBeenCalled()

    const agyPreview = await opsEnabledAgy.generatePreview?.({
      action: "delegate_antigravity_subagent",
      task: "审校第 5 章伏笔衔接",
      role: "reviewer",
    })
    expect(agyPreview).toContain("--sandbox")
    expect(agyPreview).toContain("Draft-first")

    const agyOut = await opsEnabledAgy.execute({
      action: "delegate_antigravity_subagent",
      task: "审校第 5 章伏笔衔接",
      role: "reviewer",
    })
    expect(runSubagentMock).toHaveBeenCalledWith(
      expect.objectContaining({ role: "reviewer", sandbox: true, workspacePath: "/proj" }),
      expect.any(Object),
    )
    expect(agyOut).toContain("第 5 章伏笔衔接良好")

    // 4. restore_trash_domain：永久 hard_confirm + 严格 stamp（拒绝穿越、双重编码、尾随点、空白、Windows 保留字符）与未知域
    expect(opsEnabledAgy.resolvePermission?.({ action: "restore_trash_domain" })).toBe("confirm")
    for (const badStampValue of ["../escape", "%252e%252e", "2026-01-01.", " 2026-01-01 ", "bad:stamp"]) {
      await expect(
        opsEnabledAgy.generatePreview?.({
          action: "restore_trash_domain",
          stamp: badStampValue,
          domainId: "caches",
        }),
      ).rejects.toThrow("restore_trash_domain")
      const badStampOut = await opsEnabledAgy.execute({
        action: "restore_trash_domain",
        stamp: badStampValue,
        domainId: "caches",
      })
      expect(badStampOut).toContain("错误：restore_trash_domain 执行失败")
    }
    await expect(
      opsEnabledAgy.generatePreview?.({
        action: "restore_trash_domain",
        stamp: "2026-01-01_00-00-00",
        domainId: "unknown_domain",
      }),
    ).rejects.toThrow("未知数据域")

    // 5. 批准后有界续推白名单与项目生命周期识别助手
    expect(
      isPostApprovalContinuationEligible({
        name: "maintenance_ops_studio",
        arguments: { action: "delegate_antigravity_subagent", task: "review" },
      }),
    ).toBe(true)
    expect(
      isPostApprovalContinuationEligible({
        name: "maintenance_ops_studio",
        arguments: { action: "project_create", name: "X", parentDir: "D:/TrustedBooks" },
      }),
    ).toBe(false)
    expect(
      resolveCanonicalProjectLifecycleAction({
        name: "maintenance_ops_studio",
        params: { action: "project_create", name: "X", parentDir: "D:/TrustedBooks" },
      }),
    ).toBe("project_create")
    expect(
      resolveCanonicalProjectLifecycleAction({
        name: "maintenance_ops_studio",
        params: { action: "export_book" },
      }),
    ).toBeNull()
  })

  it("STD-001: maintenance_ops_studio 桥接 delegate_antigravity_subagent 的 sandbox 参数 fail-closed 对齐（非布尔/false/true/null/缺省）", async () => {
    const runSubagentMock = vi.fn(
      async (): Promise<AntigravitySubagentResult> => ({
        ok: true,
        role: "reviewer",
        sandbox: true,
        workspacePath: "/proj",
        binaryPath: "/bin/agy",
        status: "completed",
        conversationId: "conv-agy-std001",
        response: "沙箱一致性校验通过。",
        error: null,
        stderrSummary: null,
        durationSeconds: 1.5,
        numTurns: 1,
        usage: null,
        exitCode: 0,
      }),
    )

    const opsEnabledAgy = createMaintenanceOpsStudioTool("/proj", {
      autonomyMode: "high_autonomy",
      llmConfig: TEST_LLM,
      enableAntigravitySubagentTool: true,
      antigravitySubagentDeps: {
        isDesktop: () => true,
        runSubagent: runSubagentMock,
      },
    })

    // 1. 非布尔 sandbox 值在预览与执行阶段均 fail-closed，且绝不触发底层执行
    for (const invalidSandbox of ["false", "yes", 0, {}] as const) {
      await expect(
        opsEnabledAgy.generatePreview?.({
          action: "delegate_antigravity_subagent",
          task: "审校第 5 章伏笔衔接",
          sandbox: invalidSandbox,
        }),
      ).rejects.toThrow("sandbox 参数必须为布尔值")

      const invalidOut = await opsEnabledAgy.execute({
        action: "delegate_antigravity_subagent",
        task: "审校第 5 章伏笔衔接",
        sandbox: invalidSandbox,
      })
      expect(invalidOut).toBe("错误：delegate_antigravity_subagent 执行失败 - sandbox 参数必须为布尔值")
      expect(runSubagentMock).not.toHaveBeenCalled()
    }

    // 2. 显式 sandbox: false 在预览与执行阶段均被安全锁定拦截，且绝不触发底层执行
    await expect(
      opsEnabledAgy.generatePreview?.({
        action: "delegate_antigravity_subagent",
        task: "审校第 5 章伏笔衔接",
        sandbox: false,
      }),
    ).rejects.toThrow("禁止关闭沙箱")

    const falseOut = await opsEnabledAgy.execute({
      action: "delegate_antigravity_subagent",
      task: "审校第 5 章伏笔衔接",
      sandbox: false,
    })
    expect(falseOut).toBe(
      "错误：delegate_antigravity_subagent 执行失败 - 安全锁定：受控 Antigravity 子智能体强制开启 --sandbox，禁止关闭沙箱",
    )
    expect(runSubagentMock).not.toHaveBeenCalled()

    // 3. sandbox 为 true / null / undefined / 缺省时均放行，且底层始终强制以 sandbox: true 执行
    const allowedCases: Array<Record<string, unknown>> = [
      { action: "delegate_antigravity_subagent", task: "审校第 5 章伏笔衔接", role: "reviewer", sandbox: true },
      { action: "delegate_antigravity_subagent", task: "审校第 5 章伏笔衔接", role: "reviewer", sandbox: null },
      { action: "delegate_antigravity_subagent", task: "审校第 5 章伏笔衔接", role: "reviewer", sandbox: undefined },
      { action: "delegate_antigravity_subagent", task: "审校第 5 章伏笔衔接", role: "reviewer" },
    ]
    for (const params of allowedCases) {
      runSubagentMock.mockClear()
      const preview = await opsEnabledAgy.generatePreview?.(params)
      expect(preview).toContain("--sandbox")
      expect(preview).toContain("Draft-first")

      const out = await opsEnabledAgy.execute(params)
      expect(runSubagentMock).toHaveBeenCalledTimes(1)
      expect(runSubagentMock).toHaveBeenCalledWith(
        expect.objectContaining({ role: "reviewer", sandbox: true, workspacePath: "/proj" }),
        expect.any(Object),
      )
      expect(out).toContain("沙箱一致性校验通过")
    }
  })

  it("P1-2 / P1-5 / P2-2: toggle_mcp_server 防提权、restore_backup 双重编码拦截、update_model_route 预览与连续配置写入合并", async () => {
    const saveMcpMock = vi.fn(async () => {})
    const persistMock = vi.fn(async ({ patch, prev }) => ({ next: { ...prev, ...patch } }))
    const ops = createMaintenanceOpsStudioTool("/proj", {
      autonomyMode: "high_autonomy",
      novelConfig: { ...DEFAULT_NOVEL_CONFIG, chapterTargetChars: 3000, mainControlMaxRounds: 24 },
      persistConfigPatch: persistMock as never,
      loadMcp: async () => ({
        servers: [{ id: "srv-1", name: "Graph MCP", enabled: false, transport: "stdio", command: "node", tools: [] }],
      }),
      saveMcp: saveMcpMock as never,
    })

    // P1-2: toggle_mcp_server 禁止通过 enableUserMcpTools 提权，且先校验参数再写盘
    await expect(
      ops.generatePreview?.({
        action: "toggle_mcp_server",
        serverId: "srv-1",
        enabled: true,
        enableUserMcpTools: true,
      }),
    ).rejects.toThrow("安全红线")
    const escalateOut = await ops.execute({
      action: "toggle_mcp_server",
      serverId: "srv-1",
      enabled: true,
      enableUserMcpTools: true,
    })
    expect(escalateOut).toContain("安全红线")
    expect(saveMcpMock).not.toHaveBeenCalled()
    expect(persistMock).not.toHaveBeenCalled()

    await expect(
      ops.generatePreview?.({ action: "toggle_mcp_server", serverId: "srv-1" }),
    ).rejects.toThrow("boolean 类型的 enabled")
    const missingEnabledOut = await ops.execute({ action: "toggle_mcp_server", serverId: "srv-1" })
    expect(missingEnabledOut).toContain("boolean 类型的 enabled")
    expect(saveMcpMock).not.toHaveBeenCalled()

    const mcpPreview = await ops.generatePreview?.({
      action: "toggle_mcp_server",
      serverId: "srv-1",
      enabled: true,
    })
    expect(mcpPreview).toContain("srv-1")
    expect(mcpPreview).toContain("启用")

    // P2-2: restore_backup 在预览与执行阶段均拦截双重编码路径穿越 %252e
    await expect(
      ops.generatePreview?.({ action: "restore_backup", zipPath: "/proj/backups/%252e%252e/evil.zip" }),
    ).rejects.toThrow("编码路径穿越")
    const restoreEncodedOut = await ops.execute({
      action: "restore_backup",
      zipPath: "/proj/backups/%252e%252e/evil.zip",
    })
    expect(restoreEncodedOut).toContain("编码路径穿越")

    // P2-2: update_model_route 预览展示具体角色与模型
    const routePreview = await ops.generatePreview?.({
      action: "update_model_route",
      routePatch: { reviewModel: "gpt-4.1-mini" },
    })
    expect(routePreview).toContain("reviewModel=gpt-4.1-mini")

    // P1-5: 无 store 时同一工具实例内连续两次 update_workflow_config 必须以前一次 next 作为 prev，不互相覆写
    await ops.execute({
      action: "update_workflow_config",
      workflowPatch: { chapterTargetChars: 4200 },
    })
    await ops.execute({
      action: "update_workflow_config",
      workflowPatch: { mainControlMaxRounds: 32 },
    })
    expect(persistMock).toHaveBeenCalledTimes(2)
    expect(persistMock.mock.calls[1][0].prev.chapterTargetChars).toBe(4200)
    expect(persistMock.mock.calls[1][0].patch).toEqual({ mainControlMaxRounds: 32 })
  })
})

describe("runMainControlAgent 总管家装配集成", () => {
  it("enableStewardTools=true 时注册全部 7 个总管家工具，严格不含 write_memory/draft.accept，且透传 hitMaxRounds 与 ASCII 稳定工具掩码", async () => {
    const registry = new ToolRegistry()
    let capturedConfig: AgentConfig | undefined
    const fakeRunner = {
      async run(
        config: AgentConfig,
        _reg: unknown,
        _msgs: unknown,
        _callbacks: AgentRunCallbacks,
      ): Promise<AgentRunRecord> {
        capturedConfig = config
        return {
          toolCalls: [],
          roundsUsed: 36,
          finalText: "已触及单次轮次上限，等待续推。",
          hitMaxRounds: true,
        }
      },
    }

    const result = await runMainControlAgent({
      projectPath: "/proj",
      wikiPath: "/proj/wiki",
      goal: "检查全书状态并优化节奏",
      llmConfig: TEST_LLM,
      enableStewardTools: true,
      intentToolMask: true,
      stewardAutonomyMode: "high_autonomy",
      maxRounds: 36,
      deps: { runner: fakeRunner as never, registry },
    })

    const names = registry.list().map((t) => t.name)
    for (const stewardName of MAIN_CONTROL_STEWARD_TOOL_NAMES) {
      expect(names).toContain(stewardName)
    }
    expect(names).not.toContain("write_memory")
    expect(names).not.toContain("draft.accept")

    // Prompt Cache 稳定性：派生工具掩码按 ASCII 字典序严格排序
    const fullMask = resolveMainControlToolMask("full", { enableStewardTools: true })
    expect(fullMask).toEqual([...fullMask].sort())
    for (const stewardName of MAIN_CONTROL_STEWARD_TOOL_NAMES) {
      expect(fullMask).toContain(stewardName)
    }
    // Prompt Cache 稳定性：常驻前缀（tool_search 之前）与延迟长尾后缀均严格按 ASCII 排序，
    // 且非核心总管工具经 deferLoading 延迟加载并注入 tool_search 元工具（P1-2 / G-12）
    const toolsSent = capturedConfig?.tools ?? []
    const toolNamesSent = toolsSent.map((t) => t.name)
    const searchIdx = toolNamesSent.indexOf("tool_search")
    expect(searchIdx).toBeGreaterThan(0)
    const pinnedNames = toolNamesSent.slice(0, searchIdx)
    const deferredTools = toolsSent.slice(searchIdx + 1)
    const deferredNames = deferredTools.map((t) => t.name)
    expect(pinnedNames).toEqual([...pinnedNames].sort())
    expect(deferredNames).toEqual([...deferredNames].sort())
    expect(deferredTools.every((t) => t.deferLoading === true)).toBe(true)
    expect(deferredNames).toContain("ui_navigate")
    expect(deferredNames).toContain("maintenance_ops_studio")
    expect(pinnedNames).toContain("planning_studio")
    expect(pinnedNames).toContain("review_impact_studio")
    expect(capturedConfig?.maxRounds).toBe(36)

    // 轮次上限信号与配置透传
    expect(result.hitMaxRounds).toBe(true)
    expect(result.maxRounds).toBe(36)
    expect(result.roundsUsed).toBe(36)
  })
})
