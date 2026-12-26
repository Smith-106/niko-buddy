// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import { createDirectorPipeline } from "@/lib/novel/director"
import type { MechanicalGateAnyReport } from "./mechanical-gate"
import type { StateBridgeDeps } from "./state-bridge-types"

const mocked = vi.hoisted(() => ({
  createDirectory: vi.fn(async () => {}),
  writeFileAtomic: vi.fn(async () => {}),
  loadWorldBlueprint: vi.fn(async () => null),
  upsertCharacterEntity: vi.fn(async (_pp: string, entry: { name: string }) => `/proj/wiki/entities/characters/${entry.name}.md`),
  hasPersistedDirectorState: vi.fn(async () => false),
  loadDirectorPersisted: vi.fn(),
  collectProjectSnapshot: vi.fn(),
  saveOutlineModel: vi.fn(async () => ({ path: "/proj/wiki/outlines/model.json" })),
  tryAdvanceOverride: null as null | (() => { state: ReturnType<typeof createDirectorPipeline>; advanced: boolean; completed: boolean; blockedReason?: string; gap?: string }),
  validateOutlineOverride: null as null | (() => { ok: boolean; issues: string[] }),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: mocked.createDirectory,
    writeFileAtomic: mocked.writeFileAtomic,
  }
})

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    loadWorldBlueprint: mocked.loadWorldBlueprint,
  }
})

vi.mock("@/lib/novel/director", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/director")>()
  return {
    ...actual,
    upsertCharacterEntity: mocked.upsertCharacterEntity,
    hasPersistedDirectorState: mocked.hasPersistedDirectorState,
    loadDirectorPersisted: mocked.loadDirectorPersisted,
    collectProjectSnapshot: mocked.collectProjectSnapshot,
    saveOutlineModel: mocked.saveOutlineModel,
    tryAdvanceDirector: (...args: Parameters<typeof actual.tryAdvanceDirector>) =>
      mocked.tryAdvanceOverride ? mocked.tryAdvanceOverride() : actual.tryAdvanceDirector(...args),
    validateOutlineModel: (...args: Parameters<typeof actual.validateOutlineModel>) =>
      mocked.validateOutlineOverride ? mocked.validateOutlineOverride() : actual.validateOutlineModel(...args),
  }
})

import {
  clearInspectJobs,
  executeOutlineWrite,
  getInspectJobsEpoch,
  inspectJobs,
  resolveMechanicalGateWorkflowHint,
  runDirectorCheckReadOnly,
  selectChapter,
  upsertCharacterEntityFromParams,
} from "./state-bridge-ops"
import { runRegisteredProjectResetCallbacks } from "@/lib/project-reset-registry"

function makeMinimalDeps(): StateBridgeDeps {
  return {
    readProjectPath: () => "/proj",
    loadStatus: async () => null,
    listChapters: async () => [],
    readFileText: async () => "",
    readSetting: () => null,
    writeSetting: async (_k, v) => v,
    startPipeline: () => ({ ok: true }),
    startPipelineBatch: () => ({ ok: true }),
    startDirectorAdvance: () => ({ ok: true }),
    startOutlineGeneration: () => ({ ok: true }),
    upsertCharacter: async () => ({}),
    readPipeline: () => null,
    writeChapterDraft: async () => ({}),
    resolveFormalPath: () => ({}),
    inspectContext: async () => ({}),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocked.tryAdvanceOverride = null
  mocked.validateOutlineOverride = null
  mocked.loadWorldBlueprint.mockResolvedValue(null)
  mocked.loadDirectorPersisted.mockResolvedValue({
    fileVersion: 1,
    state: createDirectorPipeline(),
    ideaInput: { title: "", genre: "", coreConflict: "" },
  })
  mocked.collectProjectSnapshot.mockImplementation(async (_pp: string, idea: { title: string; genre: string; coreConflict: string }) => ({
    idea,
    worldComplete: false,
    protagonistNamed: false,
    antagonistNamed: false,
    frameworkChosen: false,
    volumesPlanned: false,
    firstChapterReady: false,
  }))
})

describe("state-bridge-ops — 角色写入、章号回退、导演只读探针、大纲写入与门控提示覆盖", () => {
  it("upsertCharacterEntityFromParams 校验非空字符串、合法 role 三枚举并写入实体", async () => {
    await expect(upsertCharacterEntityFromParams("/proj", { role: 123 })).rejects.toThrow("role")
    await expect(upsertCharacterEntityFromParams("/proj", { role: "   " })).rejects.toThrow("role")
    await expect(upsertCharacterEntityFromParams("/proj", { role: "villain" })).rejects.toThrow("只接受")

    for (const role of ["protagonist", "antagonist", "supporting"] as const) {
      const res = await upsertCharacterEntityFromParams("/proj", {
        name: " 林澈 ",
        role,
        desire: " 寻回真相 ",
        flaw: " 多疑 ",
      })
      expect(res).toEqual({
        name: "林澈",
        role,
        path: "/proj/wiki/entities/characters/林澈.md",
      })
    }
    expect(mocked.upsertCharacterEntity).toHaveBeenCalledTimes(3)

    // 透传可选 summary / aliases / relationships 并校验非法类型
    const rich = (await upsertCharacterEntityFromParams("/proj", {
      name: "周守业",
      role: "protagonist",
      desire: "保命飞升",
      flaw: "谨小慎微",
      summary: "外门执事",
      aliases: ["周执事"],
      relationships: [{ target: "青云宗", relation: "效力", note: "外门" }],
    })) as { relationshipCount?: number }
    expect(rich.relationshipCount).toBe(1)
    expect(mocked.upsertCharacterEntity).toHaveBeenLastCalledWith(
      "/proj",
      expect.objectContaining({
        name: "周守业",
        summary: "外门执事",
        aliases: ["周执事"],
        relationships: [{ target: "青云宗", relation: "效力", note: "外门" }],
      }),
    )
    await expect(
      upsertCharacterEntityFromParams("/proj", {
        name: "甲",
        role: "supporting",
        desire: "d",
        flaw: "f",
        relationships: [{ target: "", relation: "敌对" }],
      }),
    ).rejects.toThrow("relationships")
  })

  it("selectChapter 对不含数字的章节名回退使用 ordinal 作为 number", () => {
    const selected = selectChapter(
      [
        { name: "第1章.md", path: "/proj/wiki/chapters/第1章.md" },
        { name: "序言.md", path: "/proj/wiki/chapters/序言.md" },
      ],
      "序言.md",
    )
    expect(selected.index).toBe(2)
    expect(selected.number).toBe(2)
  })

  it("runDirectorCheckReadOnly 覆盖默认依赖、loadWorldBlueprint 降级与 probe.gap 缺失回退 phaseGapHint", async () => {
    mocked.loadWorldBlueprint.mockRejectedValueOnce(new Error("bp fail"))
    const resDefault = await runDirectorCheckReadOnly("/proj")
    expect(resDefault.worldBlueprintPresent).toBe(false)
    expect(resDefault.hasPersistedState).toBe(false)

    // tryAdvanceDirector 返回 advanced=false 且 gap=undefined 时回退调用 phaseGapHint
    const worldState = createDirectorPipeline()
    worldState.currentPhase = "world"
    mocked.tryAdvanceOverride = () => ({
      state: worldState,
      advanced: false,
      completed: false,
      blockedReason: "gate_blocked",
    })
    const resGapFallback = await runDirectorCheckReadOnly("/proj", {
      hasPersistedDirectorState: async () => true,
      loadDirectorPersisted: async () => ({
        fileVersion: 1,
        state: worldState,
        ideaInput: { title: "书", genre: "奇幻", coreConflict: "争端" },
      }),
      loadWorldBlueprint: async () => null,
      collectProjectSnapshot: async (_pp, idea) => ({
        idea,
        worldComplete: false,
        protagonistNamed: false,
        antagonistNamed: false,
        frameworkChosen: false,
        volumesPlanned: false,
        firstChapterReady: false,
      }),
    })
    expect((resGapFallback.probe as { canAdvance: boolean }).canAdvance).toBe(false)
    expect((resGapFallback.probe as { gapHint: string | null }).gapHint).toBeTruthy()
  })

  it("executeOutlineWrite 覆盖参数类型/未知键/syncModel 校验、默认写入依赖与 validation_failed 分支", async () => {
    const deps = makeMinimalDeps()
    await expect(
      executeOutlineWrite("/proj", null as unknown as Record<string, unknown>, deps),
    ).rejects.toThrow("必须是对象")
    await expect(
      executeOutlineWrite("/proj", [] as unknown as Record<string, unknown>, deps),
    ).rejects.toThrow("必须是对象")
    await expect(
      executeOutlineWrite("/proj", { filename: "a.md", content: "# x", extra: true }, deps),
    ).rejects.toThrow("参数未知")
    await expect(
      executeOutlineWrite("/proj", { filename: "a.md", content: "# x", syncModel: "yes" }, deps),
    ).rejects.toThrow("boolean")

    // 默认 outlineWriteDeps 成功同步模型
    const validMd = "# 第一卷 启程\n\n## 第1章 初遇\n- 目标：见面\n"
    const synced = await executeOutlineWrite("/proj", { filename: "main.md", content: validMd }, deps)
    expect(synced.modelSynced).toBe(true)
    expect(mocked.createDirectory).toHaveBeenCalled()
    expect(mocked.writeFileAtomic).toHaveBeenCalled()
    expect(mocked.saveOutlineModel).toHaveBeenCalled()

    // validateOutlineModel 失败时记录 modelSyncSkippedReason="validation_failed"
    mocked.validateOutlineOverride = () => ({ ok: false, issues: ["章号冲突"] })
    const invalid = await executeOutlineWrite("/proj", { filename: "dup.md", content: validMd }, deps)
    expect(invalid.modelSynced).toBe(false)
    expect(invalid.modelSyncSkippedReason).toBe("validation_failed")
  })

  it("resolveMechanicalGateWorkflowHint 覆盖无 workflowHint/summary/gates 时的 consistency、anti_ai、warning 与 pass 回退", () => {
    const p0Hint = resolveMechanicalGateWorkflowHint(
      { verdict: "fail", blockingGate: "consistency" } as unknown as MechanicalGateAnyReport,
      "compact",
    )
    expect(p0Hint.length).toBeGreaterThan(0)

    const p1Hint = resolveMechanicalGateWorkflowHint(
      { verdict: "fail", blockingGate: "anti_ai" } as unknown as MechanicalGateAnyReport,
      "compact",
    )
    expect(p1Hint.length).toBeGreaterThan(0)

    const warnHint = resolveMechanicalGateWorkflowHint(
      { verdict: "warning", blockingGate: null } as unknown as MechanicalGateAnyReport,
      "compact",
    )
    expect(warnHint.length).toBeGreaterThan(0)

    const passHint = resolveMechanicalGateWorkflowHint(
      { verdict: "mechanical_pass_pending_semantic", blockingGate: null } as unknown as MechanicalGateAnyReport,
      "compact",
    )
    expect(passHint.length).toBeGreaterThan(0)
  })

  it("DISC-011: clearInspectJobs and runRegisteredProjectResetCallbacks() clear inspectJobs and bump epoch", () => {
    clearInspectJobs()
    const epochBefore = getInspectJobsEpoch()
    inspectJobs.set("cinspect_a", {
      kind: "inspect",
      status: "done",
      startedAt: 1,
      finishedAt: 2,
      value: { secret: "proj-a" },
      projectPath: "/projA",
    })
    expect(inspectJobs.size).toBe(1)

    runRegisteredProjectResetCallbacks()

    expect(inspectJobs.size).toBe(0)
    expect(getInspectJobsEpoch()).toBeGreaterThan(epochBefore)
  })
})
