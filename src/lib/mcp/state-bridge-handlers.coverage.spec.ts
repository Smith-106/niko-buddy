// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createDirectorPipeline } from "@/lib/novel/director"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { runRegisteredProjectResetCallbacks } from "@/lib/project-reset-registry"
import { clearInspectJobs, inspectJobs, MAX_INSPECT_JOBS } from "./state-bridge-ops"
import { dispatchStateRequest } from "./state-bridge-handlers"
import {
  MAX_MECHANICAL_GATE_TEXT_CHARS,
  type StateBridgeDeps,
  type StateRequestPayload,
} from "./state-bridge-types"
import type { MechanicalGateAnyReport } from "./mechanical-gate"

const mockedFns = vi.hoisted(() => ({
  runMechanicalGateForMcp: vi.fn(),
  runPrepareWriteContext: vi.fn(),
  runForeshadowingList: vi.fn(),
  runCharacterRead: vi.fn(),
  runOutlineRead: vi.fn(),
  runStyleExemplars: vi.fn(),
  runChapterSearch: vi.fn(),
  runDraftDiff: vi.fn(),
  runAuditLongformHealth: vi.fn(),
  runSkillsList: vi.fn(),
  runSkillsGet: vi.fn(),
  listSimulations: vi.fn(),
  readSimulation: vi.fn(),
  runWorkflowNext: vi.fn(),
  runDraftPatch: vi.fn(),
  runDraftRecordReview: vi.fn(),
  runWorkflowSettleArc: vi.fn(),
  runDirectorUpsertWorld: vi.fn(),
  runDirectorCommitPhase: vi.fn(),
  runRulesUpsertBookRules: vi.fn(),
  runCompassUpdate: vi.fn(),
  runForeshadowingUpsert: vi.fn(),
  runSubplotUpsert: vi.fn(),
  activateProjectLifecycle: vi.fn(),
  recordDraftAdoptionGate: vi.fn(),
  runWorkflowPrepareChapterBundle: vi.fn(),
  runReviewAuditBundle: vi.fn(),
  runReviewL9Diagnose: vi.fn(),
  runDraftRollbackIfRegressed: vi.fn(),
  runSnapshotStageCandidate: vi.fn(),
  runDraftAccept: vi.fn(),
  runSnapshotCommit: vi.fn(),
  runEntityUpsert: vi.fn(),
  runBulkSeedPlanningGraph: vi.fn(),
  runChapterBatchImportVerified: vi.fn(),
  writeChapterDraftDefault: vi.fn(),
}))

vi.mock("./mechanical-gate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mechanical-gate")>()
  return { ...actual, runMechanicalGateForMcp: mockedFns.runMechanicalGateForMcp }
})

vi.mock("./context-inspection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./context-inspection")>()
  return { ...actual, runPrepareWriteContext: mockedFns.runPrepareWriteContext }
})

vi.mock("./atomic-read-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./atomic-read-tools")>()
  return {
    ...actual,
    runForeshadowingList: mockedFns.runForeshadowingList,
    runCharacterRead: mockedFns.runCharacterRead,
    runOutlineRead: mockedFns.runOutlineRead,
    runStyleExemplars: mockedFns.runStyleExemplars,
    runChapterSearch: mockedFns.runChapterSearch,
  }
})

vi.mock("./phase3-read-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./phase3-read-tools")>()
  return {
    ...actual,
    runDraftDiff: mockedFns.runDraftDiff,
    runAuditLongformHealth: mockedFns.runAuditLongformHealth,
  }
})

vi.mock("./skills-read-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./skills-read-tools")>()
  return {
    ...actual,
    runSkillsList: mockedFns.runSkillsList,
    runSkillsGet: mockedFns.runSkillsGet,
  }
})

vi.mock("./deduction-read-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deduction-read-tools")>()
  return {
    ...actual,
    listSimulations: mockedFns.listSimulations,
    readSimulation: mockedFns.readSimulation,
  }
})

vi.mock("./workflow-draft-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workflow-draft-tools")>()
  return {
    ...actual,
    runWorkflowNext: mockedFns.runWorkflowNext,
    runDraftPatch: mockedFns.runDraftPatch,
    runDraftRecordReview: mockedFns.runDraftRecordReview,
    runWorkflowSettleArc: mockedFns.runWorkflowSettleArc,
  }
})

vi.mock("./planning-write-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./planning-write-tools")>()
  return {
    ...actual,
    runDirectorUpsertWorld: mockedFns.runDirectorUpsertWorld,
    runDirectorCommitPhase: mockedFns.runDirectorCommitPhase,
    runRulesUpsertBookRules: mockedFns.runRulesUpsertBookRules,
    runCompassUpdate: mockedFns.runCompassUpdate,
    runForeshadowingUpsert: mockedFns.runForeshadowingUpsert,
    runSubplotUpsert: mockedFns.runSubplotUpsert,
  }
})

vi.mock("@/lib/project-activation", () => ({
  activateProjectLifecycle: mockedFns.activateProjectLifecycle,
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    recordDraftAdoptionGate: mockedFns.recordDraftAdoptionGate,
  }
})

vi.mock("./bundle-tools", () => ({
  runWorkflowPrepareChapterBundle: mockedFns.runWorkflowPrepareChapterBundle,
  runReviewAuditBundle: mockedFns.runReviewAuditBundle,
}))

vi.mock("./l9-diagnose-tool", () => ({
  runReviewL9Diagnose: mockedFns.runReviewL9Diagnose,
  runDraftRollbackIfRegressed: mockedFns.runDraftRollbackIfRegressed,
}))

vi.mock("./snapshot-staging-tool", () => ({
  runSnapshotStageCandidate: mockedFns.runSnapshotStageCandidate,
}))

vi.mock("./formal-commit-tools", () => ({
  runDraftAccept: mockedFns.runDraftAccept,
  runSnapshotCommit: mockedFns.runSnapshotCommit,
  runEntityUpsert: mockedFns.runEntityUpsert,
}))

vi.mock("./bulk-import-tools", () => ({
  runBulkSeedPlanningGraph: mockedFns.runBulkSeedPlanningGraph,
  runChapterBatchImportVerified: mockedFns.runChapterBatchImportVerified,
}))

vi.mock("./draft-actions", () => ({
  writeChapterDraft: mockedFns.writeChapterDraftDefault,
}))

const makeDraft = (overrides: Partial<ChapterDraft> = {}): ChapterDraft => ({
  id: "draft_01",
  chapterName: "chapter-001.md",
  content: "第一行\n第二行\n第三行\n第四行",
  createdAt: 1700000000000,
  status: "draft",
  ...overrides,
})

const store = new Map<string, string>()

function makeDeps(overrides: Partial<StateBridgeDeps> = {}): StateBridgeDeps {
  return {
    readProjectPath: () => "/proj",
    loadStatus: async () => ({ phase: "drafting" }),
    listChapters: async () => [
      { name: "chapter-001.md", path: "/proj/wiki/chapters/chapter-001.md" },
      { name: "chapter-002.md", path: "/proj/wiki/chapters/chapter-002.md" },
    ],
    readFileText: async () => "line1\nline2\nline3\nline4",
    readSetting: (key) => (store.has(key) ? store.get(key) : null),
    writeSetting: async (key, value) => {
      store.set(key, String(value))
      return value
    },
    startPipeline: () => ({ ok: true, taskId: "pipe-1" }),
    startPipelineBatch: () => ({ ok: true, taskIds: ["pipe-1", "pipe-2"] }),
    startDirectorAdvance: () => ({ ok: true, taskId: "dir-1" }),
    startOutlineGeneration: () => ({ ok: true, taskId: "out-1" }),
    upsertCharacter: async () => ({ name: "林澈", role: "protagonist", path: "/proj/wiki/entities/characters/林澈.md" }),
    readPipeline: () => ({ taskId: "pipe-1", status: "running" }),
    writeChapterDraft: async () => ({ draftId: "draft_01", path: "/proj/.novel/drafts/draft_01.md" }),
    resolveFormalPath: () => ({ kind: "chapter", path: "/proj/wiki/chapters/chapter-001.md" }),
    inspectContext: async (input) => {
      await input.recheckChapter?.()
      return { ok: true, chapter: input.chapter.name }
    },
    ...overrides,
  }
}

const defaultFallbackDrafts = async (): Promise<ChapterDraft[]> => [makeDraft()]

function req(op: StateRequestPayload["op"], overrides: Partial<StateRequestPayload> = {}): StateRequestPayload {
  return { id: "req-cov", op, ...overrides }
}

beforeEach(() => {
  store.clear()
  inspectJobs.clear()
  for (const fn of Object.values(mockedFns)) fn.mockReset()
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => (store.has(k) ? store.get(k) ?? null : null),
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  })
})

afterEach(() => {
  inspectJobs.clear()
  vi.unstubAllGlobals()
})

describe("state-bridge-handlers — settings & project activation branches", () => {
  it("handles set missing key/value, read-only key, secret_ref validation, and writer error", async () => {
    const d = makeDeps({
      writeSetting: async () => {
        throw new Error("磁盘已满")
      },
    })
    const missingKey = await dispatchStateRequest(req("set", { value: "x" }), d, defaultFallbackDrafts)
    expect(missingKey.ok).toBe(false)

    const unknownKey = await dispatchStateRequest(req("set", { key: "unknown-k", value: "x" }), d, defaultFallbackDrafts)
    expect(unknownKey.ok).toBe(false)

    const readonlyKey = await dispatchStateRequest(req("set", { key: "lk-chat-height", value: 320 }), d, defaultFallbackDrafts)
    expect(readonlyKey.ok).toBe(false)

    const missingVal = await dispatchStateRequest(req("set", { key: "theme" }), d, defaultFallbackDrafts)
    expect(missingVal.ok).toBe(false)

    await expect(dispatchStateRequest(req("set", { key: "theme", value: "dark" }), d, defaultFallbackDrafts)).rejects.toThrow("磁盘已满")

    const secretRefBad = await dispatchStateRequest(
      req("set", { key: "theme", value: { secret_ref: { category: "invalid_cat", id: "k" } } }),
      makeDeps(),
      defaultFallbackDrafts,
    )
    expect(secretRefBad.ok).toBe(false)

    const secretOk = await dispatchStateRequest(
      req("get", { key: "lk-chat-height" }),
      makeDeps({ readSetting: () => "240" }),
      defaultFallbackDrafts,
    )
    expect(secretOk.ok).toBe(true)

    const blockedDirect = await dispatchStateRequest(
      req("set", { key: "verifiedAutoAcceptEnabled", value: true }),
      makeDeps(),
      defaultFallbackDrafts,
    )
    expect(blockedDirect.ok).toBe(false)
    expect(blockedDirect.error).toContain("verifiedAutoAcceptEnabled")

    const blockedNested = await dispatchStateRequest(
      req("set", { key: "novelConfig.verifiedAutoAcceptEnabled", value: true }),
      makeDeps(),
      defaultFallbackDrafts,
    )
    expect(blockedNested.ok).toBe(false)
    expect(blockedNested.error).toContain("verifiedAutoAcceptEnabled")
  })

  it("handles project-activate invalid params, default fallback, and injected dep", async () => {
    const d = makeDeps()
    expect((await dispatchStateRequest(req("project-activate", { params: "bad" as never }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("project-activate", { params: [] as never }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("project-activate", { params: { mode: "open", path: "   " } }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("project-activate", { params: { mode: "bad", path: "/p" } }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("project-activate", { params: { mode: "open", path: "/p", name: 123 } }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("project-activate", { params: { mode: "open", path: "/p", name: "  " } }), d, defaultFallbackDrafts)).ok).toBe(false)

    mockedFns.activateProjectLifecycle.mockResolvedValueOnce({
      projectPath: "/p",
      projectId: "pid",
      name: "新书",
      mode: "create",
    })
    const defaultRes = await dispatchStateRequest(
      req("project-activate", { params: { mode: "create", path: "/p", name: " 新书 " } }),
      d,
      defaultFallbackDrafts,
    )
    expect(defaultRes.ok).toBe(true)
    expect(mockedFns.activateProjectLifecycle).toHaveBeenCalledWith(expect.objectContaining({ path: "/p", name: "新书", mode: "create" }))

    const customActivate = vi.fn(async (input: { path: string; name?: string; mode: string }) => ({ ok: true, ...input }))
    const injectedRes = await dispatchStateRequest(
      req("project-activate", { params: { mode: "switch", path: "/p2" } }),
      makeDeps({ activateProject: customActivate }),
      defaultFallbackDrafts,
    )
    expect(injectedRes.ok).toBe(true)
    expect(customActivate).toHaveBeenCalledWith({ path: "/p2", name: undefined, mode: "switch" })
  })
})

describe("state-bridge-handlers — chapters, pipeline, director, drafts & outline", () => {
  it("handles chapter-read validation and empty project/chapter states", async () => {
    const emptyProjDeps = makeDeps({ readProjectPath: () => "" })
    await expect(dispatchStateRequest(req("project"), emptyProjDeps, defaultFallbackDrafts)).rejects.toThrow("未打开项目")

    const noChapters = makeDeps({ listChapters: async () => [] })
    expect((await dispatchStateRequest(req("chapter-read", { path: "1" }), noChapters, defaultFallbackDrafts)).ok).toBe(false)

    const d = makeDeps()
    expect((await dispatchStateRequest(req("chapter-read", { path: "" }), d, defaultFallbackDrafts)).ok).toBe(false)
    const chNegOffset = await dispatchStateRequest(req("chapter-read", { path: "1", offset: -1 }), d, defaultFallbackDrafts)
    expect(chNegOffset.ok).toBe(true)
    expect((chNegOffset.value as { offset: number }).offset).toBe(0)
    const chZeroLimit = await dispatchStateRequest(req("chapter-read", { path: "1", limit: 0 }), d, defaultFallbackDrafts)
    expect(chZeroLimit.ok).toBe(true)
    expect((chZeroLimit.value as { limit: number }).limit).toBe(1)

    const projectStateRes = await dispatchStateRequest(req("project-state"), d, defaultFallbackDrafts)
    expect(projectStateRes.ok).toBe(true)

    const chListRes = await dispatchStateRequest(req("chapter-list"), d, defaultFallbackDrafts)
    expect(chListRes.ok).toBe(true)
  })

  it("handles pipeline, director-check, outline-write, character-upsert, and draft ops", async () => {
    const bumpSpy = vi.fn()
    const d = makeDeps({
      onDraftWritten: bumpSpy,
      directorCheckDeps: {
        hasPersistedDirectorState: async () => true,
        loadDirectorPersisted: async () => ({
          fileVersion: 1,
          state: createDirectorPipeline(),
          ideaInput: { title: "t", genre: "g", coreConflict: "c" },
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
      },
      outlineWriteDeps: {
        createDirectory: async () => {},
        writeFileAtomic: async () => {},
        saveOutlineModel: async () => ({ path: "/proj/wiki/outlines/model.json" }),
      },
    })

    expect((await dispatchStateRequest(req("pipeline-start", { params: { chapter: 1 } }), d, defaultFallbackDrafts)).ok).toBe(true)
    expect((await dispatchStateRequest(req("pipeline-start-batch", { params: { chapters: [1] } }), d, defaultFallbackDrafts)).ok).toBe(true)
    expect((await dispatchStateRequest(req("pipeline-status", { params: { taskId: "pipe-1" } }), d, defaultFallbackDrafts)).ok).toBe(true)
    expect((await dispatchStateRequest(req("pipeline-status", { params: {} }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("director-advance", { params: {} }), d, defaultFallbackDrafts)).ok).toBe(true)
    expect((await dispatchStateRequest(req("outline-generate", { params: {} }), d, defaultFallbackDrafts)).ok).toBe(true)
    expect((await dispatchStateRequest(req("character-upsert", { params: { name: "林澈" } }), d, defaultFallbackDrafts)).ok).toBe(true)

    expect((await dispatchStateRequest(req("director-check", { params: "bad" as never }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("director-check", { params: [] as never }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("director-check", { params: {} }), d, defaultFallbackDrafts)).ok).toBe(true)

    const outlineOk = await dispatchStateRequest(
      req("outline-write", { params: { filename: "main.md", content: "# 大纲", syncModel: false } }),
      d,
      defaultFallbackDrafts,
    )
    expect(outlineOk.ok).toBe(true)

    const draftWriteOk = await dispatchStateRequest(
      req("draft-write", { params: { chapterName: "ch1", content: "正文" } }),
      d,
      defaultFallbackDrafts,
    )
    expect(draftWriteOk.ok).toBe(true)
    expect(bumpSpy).toHaveBeenCalled()

    const listViaFallback = await dispatchStateRequest(req("draft-list"), d, defaultFallbackDrafts)
    expect(listViaFallback.ok).toBe(true)

    expect((await dispatchStateRequest(req("draft-read", { params: {} }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("draft-read", { params: { draftId: "missing" } }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("draft-read", { params: { draftId: "draft_01" }, offset: -1 }), d, defaultFallbackDrafts)).ok).toBe(true)
    expect((await dispatchStateRequest(req("draft-read", { params: { draftId: "draft_01" }, offset: Number.NaN }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("draft-read", { params: { draftId: "draft_01" }, limit: Number.NaN }), d, defaultFallbackDrafts)).ok).toBe(false)
    const draftReadOk = await dispatchStateRequest(
      req("draft-read", { params: { draftId: "draft_01" }, offset: 1, limit: 2 }),
      d,
      defaultFallbackDrafts,
    )
    expect(draftReadOk.ok).toBe(true)
  })
})

describe("state-bridge-handlers — mechanical gate & context inspect/prepare jobs", () => {
  it("validates all gate-check-mechanical parameter branches and default fallback runner", async () => {
    const runGateSpy = vi.fn(async () => ({
      detailLevel: "compact" as const,
      mechanicalOnly: true as const,
      semanticReviewCompleted: false as const,
      verdict: "mechanical_pass_pending_semantic" as const,
      blockingGate: null,
      chapterNumber: 1,
      genre: null,
      workflowHint: "",
      summary: {
        verdict: "mechanical_pass_pending_semantic" as const,
        blockingGate: null,
        p0ErrorCount: 0,
        p0WarningCount: 0,
        p1ErrorCount: 0,
        p1WarningCount: 0,
        p2Status: "pending" as const,
        nextAction: "proceed_to_p2_semantic_review",
      },
    }) as unknown as MechanicalGateAnyReport)
    const d = makeDeps({ runMechanicalGate: runGateSpy })

    expect((await dispatchStateRequest(req("gate-check-mechanical", { params: {} }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("gate-check-mechanical", { params: { text: "a", draftId: "draft_01" } }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("gate-check-mechanical", { params: { text: 123 } }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect(
      (
        await dispatchStateRequest(
          req("gate-check-mechanical", { params: { text: "x".repeat(MAX_MECHANICAL_GATE_TEXT_CHARS + 1) } }),
          d,
          defaultFallbackDrafts,
        )
      ).ok,
    ).toBe(false)
    expect((await dispatchStateRequest(req("gate-check-mechanical", { params: { text: "正文", detailLevel: "bad" } }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("gate-check-mechanical", { params: { text: "正文", chapterNumber: 0 } }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("gate-check-mechanical", { params: { text: "正文", chapterNumber: 1.5 } }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("gate-check-mechanical", { params: { text: "正文", genre: 9 } }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("gate-check-mechanical", { params: { draftId: "missing" } }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect(
      (
        await dispatchStateRequest(
          req("gate-check-mechanical", { params: { chapter: 1 } }),
          makeDeps({ listChapters: async () => [], runMechanicalGate: runGateSpy }),
          defaultFallbackDrafts,
        )
      ).ok,
    ).toBe(false)
    expect((await dispatchStateRequest(req("gate-check-mechanical", { params: { chapter: 1.5 } }), d, defaultFallbackDrafts)).ok).toBe(false)

    expect((await dispatchStateRequest(req("gate-check-mechanical", { params: { text: "正文", detailLevel: "compact" } }), d, defaultFallbackDrafts)).ok).toBe(true)
    expect((await dispatchStateRequest(req("gate-check-mechanical", { params: { draftId: "draft_01", genre: "科幻" } }), d, defaultFallbackDrafts)).ok).toBe(true)
    expect((await dispatchStateRequest(req("gate-check-mechanical", { params: { chapter: 1, chapterNumber: 1 } }), d, defaultFallbackDrafts)).ok).toBe(true)

    mockedFns.runMechanicalGateForMcp.mockResolvedValueOnce({
      verdict: "warning",
      blockingGate: null,
      workflowHint: "custom hint",
    })
    const defaultRunnerRes = await dispatchStateRequest(
      req("gate-check-mechanical", { params: { text: "默认门控" } }),
      makeDeps(),
      defaultFallbackDrafts,
    )
    expect(defaultRunnerRes.ok).toBe(true)
  })

  it("covers context-inspect sync/async poll, failure, kind mismatch, prepare fallback, and MAX_INSPECT_JOBS limit", async () => {
    const d = makeDeps()
    expect((await dispatchStateRequest(req("context-inspect", { params: { chapter: "1" } }), d, defaultFallbackDrafts)).ok).toBe(true)

    // Unknown job & kind mismatch
    expect((await dispatchStateRequest(req("context-inspect-poll", { params: {} }), d, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(req("context-inspect-poll", { params: { jobId: "nope" } }), d, defaultFallbackDrafts)).ok).toBe(false)

    let releaseInspect: (() => void) | undefined
    const slowDeps = makeDeps({
      inspectContext: () =>
        new Promise((resolve) => {
          releaseInspect = () => resolve({ ok: true })
        }),
    })
    const startRes = await dispatchStateRequest(
      req("context-inspect-start", { params: { chapter: "1" } }),
      slowDeps,
      defaultFallbackDrafts,
    )
    expect(startRes.ok).toBe(true)
    const jobId = (startRes.value as { jobId: string }).jobId

    const runningPoll = await dispatchStateRequest(req("context-inspect-poll", { params: { jobId } }), slowDeps, defaultFallbackDrafts)
    expect((runningPoll.value as { status: string }).status).toBe("running")

    const wrongKindPoll = await dispatchStateRequest(req("context-prepare-poll", { params: { jobId } }), slowDeps, defaultFallbackDrafts)
    expect(wrongKindPoll.ok).toBe(false)

    releaseInspect?.()
    await Promise.resolve()
    await Promise.resolve()
    const donePoll = await dispatchStateRequest(req("context-inspect-poll", { params: { jobId } }), slowDeps, defaultFallbackDrafts)
    expect((donePoll.value as { status: string }).status).toBe("done")

    // Async failure path
    const failDeps = makeDeps({
      inspectContext: async () => {
        throw new Error("回读超时")
      },
    })
    const failStart = await dispatchStateRequest(req("context-inspect-start", { params: { chapter: "1" } }), failDeps, defaultFallbackDrafts)
    const failId = (failStart.value as { jobId: string }).jobId
    await Promise.resolve()
    await Promise.resolve()
    const failPoll = await dispatchStateRequest(req("context-inspect-poll", { params: { jobId: failId } }), failDeps, defaultFallbackDrafts)
    expect((failPoll.value as { status: string; error?: string }).status).toBe("failed")

    // context-prepare-start + poll (both injected and default fallback + error)
    mockedFns.runPrepareWriteContext.mockResolvedValueOnce({ prepared: true })
    const prepDefault = await dispatchStateRequest(req("context-prepare-start", { params: { targetChapter: 1 } }), d, defaultFallbackDrafts)
    expect(prepDefault.ok).toBe(true)
    const prepDefaultId = (prepDefault.value as { jobId: string }).jobId
    await Promise.resolve()
    await Promise.resolve()
    const prepPollOk = await dispatchStateRequest(req("context-prepare-poll", { params: { jobId: prepDefaultId } }), d, defaultFallbackDrafts)
    expect((prepPollOk.value as { status: string }).status).toBe("done")

    const prepFailDeps = makeDeps({
      prepareWriteContext: async () => {
        throw new Error("prepare 失败")
      },
    })
    const prepFailStart = await dispatchStateRequest(req("context-prepare-start", { params: { targetChapter: 1 } }), prepFailDeps, defaultFallbackDrafts)
    const prepFailId = (prepFailStart.value as { jobId: string }).jobId
    await Promise.resolve()
    await Promise.resolve()
    const prepFailPoll = await dispatchStateRequest(req("context-prepare-poll", { params: { jobId: prepFailId } }), prepFailDeps, defaultFallbackDrafts)
    expect((prepFailPoll.value as { status: string }).status).toBe("failed")

    // Kind mismatch inspect-poll on prepare job
    const prepWrongPoll = await dispatchStateRequest(req("context-inspect-poll", { params: { jobId: prepDefaultId } }), d, defaultFallbackDrafts)
    expect(prepWrongPoll.ok).toBe(false)

    // Saturate MAX_INSPECT_JOBS with running jobs -> 17th start rejected
    inspectJobs.clear()
    for (let i = 0; i < MAX_INSPECT_JOBS; i += 1) {
      inspectJobs.set(`running_${i}`, { kind: "inspect", status: "running", startedAt: Date.now() })
    }
    const overflowInspect = await dispatchStateRequest(req("context-inspect-start", { params: { chapter: "1" } }), d, defaultFallbackDrafts)
    expect(overflowInspect.ok).toBe(false)
    const overflowPrepare = await dispatchStateRequest(req("context-prepare-start", { params: { targetChapter: 1 } }), d, defaultFallbackDrafts)
    expect(overflowPrepare.ok).toBe(false)
  })

  it("DISC-011: rejects cross-project poll and discards in-flight inspect/prepare jobs after project reset", async () => {
    clearInspectJobs()
    let activeProject = "/projA"
    let releaseInspect!: (value: unknown) => void
    let releasePrepare!: (value: unknown) => void
    const deps = makeDeps({
      readProjectPath: () => activeProject,
      inspectContext: () => new Promise((resolve) => { releaseInspect = resolve }),
      prepareWriteContext: () => new Promise((resolve) => { releasePrepare = resolve }),
    })

    // 1. Start inspect job in /projA and verify cross-project poll is rejected even before reset
    const inspectStart = await dispatchStateRequest(
      req("context-inspect-start", { params: { chapter: "1" } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(inspectStart.ok).toBe(true)
    const inspectJobId = (inspectStart.value as { jobId: string }).jobId

    const prepareStart = await dispatchStateRequest(
      req("context-prepare-start", { params: { targetChapter: 1 } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(prepareStart.ok).toBe(true)
    const prepareJobId = (prepareStart.value as { jobId: string }).jobId

    activeProject = "/projB"
    const crossInspectPoll = await dispatchStateRequest(
      req("context-inspect-poll", { params: { jobId: inspectJobId } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(crossInspectPoll.ok).toBe(false)
    expect(crossInspectPoll.error).toContain("跨项目")

    const crossPreparePoll = await dispatchStateRequest(
      req("context-prepare-poll", { params: { jobId: prepareJobId } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(crossPreparePoll.ok).toBe(false)
    expect(crossPreparePoll.error).toContain("跨项目")

    // 2. Project reset clears jobs; late completion of prior project's jobs must not repopulate inspectJobs
    runRegisteredProjectResetCallbacks()
    expect(inspectJobs.size).toBe(0)

    releaseInspect({ leaked: "from-projA" })
    releasePrepare({ leaked: "from-projA" })
    await Promise.resolve()
    await Promise.resolve()

    expect(inspectJobs.size).toBe(0)
    activeProject = "/projA"
    const afterResetPoll = await dispatchStateRequest(
      req("context-inspect-poll", { params: { jobId: inspectJobId } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(afterResetPoll.ok).toBe(false)
  })
})

describe("state-bridge-handlers — atomic reads, workflow/drafts & planning writes", () => {
  it("routes all atomic reads with both default fallback runners and injected deps + rules-get/formal-path validation", async () => {
    const d = makeDeps()

    expect((await dispatchStateRequest(req("rules-get", { params: { compact: "yes" } }), d, defaultFallbackDrafts)).ok).toBe(false)
    await expect(dispatchStateRequest(req("rules-get", { params: { sections: ["bad"] } }), d, defaultFallbackDrafts)).rejects.toThrow("rules-get 不支持的 section")
    const rulesInjected = await dispatchStateRequest(
      req("rules-get", { params: { sections: ["writingStyle"], compact: true } }),
      makeDeps({ readRulesSnapshot: async () => ({ sections: { writingStyle: {} } }) }),
      defaultFallbackDrafts,
    )
    expect(rulesInjected.ok).toBe(true)

    expect((await dispatchStateRequest(req("formal-path", { params: { kind: "bad" } }), d, defaultFallbackDrafts)).ok).toBe(false)
    await expect(dispatchStateRequest(req("formal-path", { params: { kind: "chapter" } }), makeDeps({ resolveFormalPath: () => { throw new Error("无效类型") } }), defaultFallbackDrafts)).rejects.toThrow("无效类型")
    expect((await dispatchStateRequest(req("formal-path", { params: { kind: "chapter", name: "chapter-001.md" } }), d, defaultFallbackDrafts)).ok).toBe(true)

    mockedFns.runForeshadowingList.mockResolvedValue({ items: [] })
    mockedFns.runCharacterRead.mockResolvedValue({ name: "林澈" })
    mockedFns.runOutlineRead.mockResolvedValue({ outline: "" })
    mockedFns.runStyleExemplars.mockResolvedValue({ exemplars: [] })
    mockedFns.runChapterSearch.mockResolvedValue({ matches: [] })
    mockedFns.runDraftDiff.mockResolvedValue({ changed: false })
    mockedFns.runAuditLongformHealth.mockResolvedValue({ healthy: true })
    mockedFns.runSkillsList.mockResolvedValue({ skills: [] })
    mockedFns.runSkillsGet.mockResolvedValue({ skill: null })
    mockedFns.listSimulations.mockResolvedValue({ items: [] })
    mockedFns.readSimulation.mockResolvedValue({ simulation: null })

    const fallbackReadOps: StateRequestPayload["op"][] = [
      "foreshadowing-list",
      "character-read",
      "outline-read",
      "style-exemplars",
      "chapter-search",
      "draft-diff",
      "audit-longform-health",
      "skills-list",
      "skills-get",
      "deduction-list",
      "deduction-read",
    ]
    for (const op of fallbackReadOps) {
      const res = await dispatchStateRequest(req(op, { params: { name: "x", id: "x" } }), d, defaultFallbackDrafts)
      expect(res.ok).toBe(true)
    }

    // Injected overrides for atomic read ops
    const injectedReadDeps = makeDeps({
      foreshadowingList: async () => ({ injected: "foreshadowingList" }),
      characterRead: async () => ({ injected: "characterRead" }),
      outlineRead: async () => ({ injected: "outlineRead" }),
      styleExemplars: async () => ({ injected: "styleExemplars" }),
      chapterSearch: async () => ({ injected: "chapterSearch" }),
      draftDiff: async () => ({ injected: "draftDiff" }),
      auditLongformHealth: async () => ({ injected: "auditLongformHealth" }),
      skillsList: async () => ({ injected: "skillsList" }),
      skillsGet: async () => ({ injected: "skillsGet" }),
      deductionList: async () => ({ injected: "deductionList" }),
      deductionRead: async () => ({ injected: "deductionRead" }),
    })
    for (const op of fallbackReadOps) {
      const res = await dispatchStateRequest(req(op, { params: {} }), injectedReadDeps, defaultFallbackDrafts)
      expect(res.ok).toBe(true)
    }
  })

  it("routes workflow, draft-patch/record-review, planning writes, and default unknown op", async () => {
    const d = makeDeps()
    const bumpSpy = vi.fn()

    mockedFns.runWorkflowNext.mockResolvedValue({ step: "draft" })
    mockedFns.runDraftPatch.mockResolvedValue({ patched: true })
    mockedFns.runDraftRecordReview.mockResolvedValue({ recorded: true })
    mockedFns.runWorkflowSettleArc.mockResolvedValue({ settled: true })
    mockedFns.runDirectorUpsertWorld.mockResolvedValue({ world: true })
    mockedFns.runDirectorCommitPhase.mockResolvedValue({ committed: true })
    mockedFns.runRulesUpsertBookRules.mockResolvedValue({ rules: true })
    mockedFns.runCompassUpdate.mockResolvedValue({ compass: true })
    mockedFns.runForeshadowingUpsert.mockResolvedValue({ foreshadowing: true })
    mockedFns.runSubplotUpsert.mockResolvedValue({ subplot: true })

    // Default fallback paths
    expect((await dispatchStateRequest(req("workflow-next", { params: {} }), d, defaultFallbackDrafts)).ok).toBe(true)
    const patchDefault = await dispatchStateRequest(
      req("draft-patch", { params: { draftId: "d1" } }),
      makeDeps({ onDraftWritten: bumpSpy }),
      defaultFallbackDrafts,
    )
    expect(patchDefault.ok).toBe(true)
    expect(bumpSpy).toHaveBeenCalledTimes(1)

    const reviewDefault = await dispatchStateRequest(
      req("draft-record-review", { params: { draftId: "d1", _trustedCallerProfile: "spoof" } }),
      d,
      defaultFallbackDrafts,
    )
    expect(reviewDefault.ok).toBe(true)
    expect(mockedFns.runDraftRecordReview).toHaveBeenCalled()
    const callParams = mockedFns.runDraftRecordReview.mock.calls[0]?.[1] as Record<string, unknown>
    expect("_trustedCallerProfile" in callParams).toBe(false)

    const planningOps: StateRequestPayload["op"][] = [
      "director-upsert-world",
      "director-commit-phase",
      "rules-upsert-book-rules",
      "compass-update",
      "foreshadowing-upsert",
      "subplot-upsert",
      "workflow-settle-arc",
    ]
    for (const op of planningOps) {
      const res = await dispatchStateRequest(req(op, { params: {} }), d, defaultFallbackDrafts)
      expect(res.ok).toBe(true)
    }

    // Injected write overrides + directorCheckDeps forwarding
    const directorDeps = { hasPersistedDirectorState: async () => true }
    const injectedWriteDeps = makeDeps({
      directorCheckDeps: directorDeps,
      onDraftWritten: bumpSpy,
      workflowNext: async () => ({ custom: "workflowNext" }),
      draftPatch: async () => ({ custom: "draftPatch" }),
      draftRecordReview: async (_pp, p) => ({ custom: p }),
      directorUpsertWorld: async () => ({ custom: "directorUpsertWorld" }),
      directorCommitPhase: async () => ({ custom: "directorCommitPhase" }),
      rulesUpsertBookRules: async () => ({ custom: "rulesUpsertBookRules" }),
      compassUpdate: async () => ({ custom: "compassUpdate" }),
      foreshadowingUpsert: async () => ({ custom: "foreshadowingUpsert" }),
      subplotUpsert: async () => ({ custom: "subplotUpsert" }),
      workflowSettleArc: async () => ({ custom: "workflowSettleArc" }),
    })

    expect((await dispatchStateRequest(req("workflow-next", { params: {} }), injectedWriteDeps, defaultFallbackDrafts)).ok).toBe(true)
    expect((await dispatchStateRequest(req("draft-patch", { params: {} }), injectedWriteDeps, defaultFallbackDrafts)).ok).toBe(true)
    expect(bumpSpy).toHaveBeenCalledTimes(2)
    expect((await dispatchStateRequest(req("draft-record-review", { params: { _trustedCallerProfile: "spoof", ok: 1 } }), injectedWriteDeps, defaultFallbackDrafts)).ok).toBe(true)
    for (const op of planningOps) {
      const res = await dispatchStateRequest(req(op, { params: {} }), injectedWriteDeps, defaultFallbackDrafts)
      expect(res.ok).toBe(true)
    }

    const unknownOp = await dispatchStateRequest(req("nonexistent-op" as StateRequestPayload["op"]), d, defaultFallbackDrafts)
    expect(unknownOp.ok).toBe(false)
    expect(unknownOp.error).toContain("不支持的 op")
  })

  it("W28: 补齐缺省 params、draft-write 提示分支、同时间戳排序、超长门控文本与 directorCheckDeps 透传", async () => {
    // 1. project-activate 省略 mode 默认 open
    const activateSpy = vi.fn(async (input: { path: string; mode: string }) => input)
    const actRes = await dispatchStateRequest(
      req("project-activate", { params: { path: "/proj-open" } }),
      makeDeps({ activateProject: activateSpy }),
      defaultFallbackDrafts,
    )
    expect(actRes.ok).toBe(true)
    expect(activateSpy).toHaveBeenCalledWith({ path: "/proj-open", mode: "open" })

    // 2. 缺省 payload.params 的各类 op
    const d = makeDeps()
    expect((await dispatchStateRequest(req("pipeline-start"), d, defaultFallbackDrafts)).ok).toBe(true)
    expect((await dispatchStateRequest(req("character-upsert"), d, defaultFallbackDrafts)).ok).toBe(true)
    await expect(dispatchStateRequest(req("outline-write"), d, defaultFallbackDrafts)).rejects.toThrow("filename")
    expect((await dispatchStateRequest(req("gate-check-mechanical"), d, defaultFallbackDrafts)).ok).toBe(false)

    mockedFns.runPrepareWriteContext.mockResolvedValueOnce({ prepared: true })
    expect((await dispatchStateRequest(req("context-prepare-start"), d, defaultFallbackDrafts)).ok).toBe(true)

    // rules-get 缺省 params 与 compact=false 注入分支
    const readRulesSpy = vi.fn(async () => ({ sections: {} }))
    expect(
      (await dispatchStateRequest(req("rules-get"), makeDeps({ readRulesSnapshot: readRulesSpy }), defaultFallbackDrafts)).ok,
    ).toBe(true)
    expect(readRulesSpy).toHaveBeenCalledWith("/proj", expect.any(Array))

    // 3. draft-write: 省略 params + 自定义 workflowHint + 空白 workflowHint 无 draftId + 非对象返回值
    const customHintRes = await dispatchStateRequest(
      req("draft-write"),
      makeDeps({ writeChapterDraft: async () => ({ draftId: "d9", workflowHint: "  自定义提示  " }) }),
      defaultFallbackDrafts,
    )
    expect((customHintRes.value as { workflowHint: string }).workflowHint).toBe("  自定义提示  ")

    const blankHintNoId = await dispatchStateRequest(
      req("draft-write", { params: {} }),
      makeDeps({ writeChapterDraft: async () => ({ workflowHint: "   " }) }),
      defaultFallbackDrafts,
    )
    expect((blankHintNoId.value as { workflowHint: string }).workflowHint).toContain("草稿已写入待审区")

    const primitiveDraftRes = await dispatchStateRequest(
      req("draft-write", { params: {} }),
      makeDeps({ writeChapterDraft: async () => "raw-ok" }),
      defaultFallbackDrafts,
    )
    expect(primitiveDraftRes.value).toBe("raw-ok")

    // 4. draft-list 同 createdAt 按 id 降序 + draft-read 省略 params 走 payload.path
    const tieDrafts = async (): Promise<ChapterDraft[]> => [
      makeDraft({ id: "draft_a", createdAt: 1000 }),
      makeDraft({ id: "draft_b", createdAt: 1000 }),
    ]
    const listRes = await dispatchStateRequest(req("draft-list"), d, tieDrafts)
    expect((listRes.value as { drafts: Array<{ draftId: string }> }).drafts.map((x) => x.draftId)).toEqual([
      "draft_b",
      "draft_a",
    ])
    const readViaPath = await dispatchStateRequest(req("draft-read", { path: "draft_a" }), d, tieDrafts)
    expect(readViaPath.ok).toBe(true)

    // 5. gate-check-mechanical: draft/chapter 正文超长 + 空白 genre 归一为 undefined
    const huge = "字".repeat(MAX_MECHANICAL_GATE_TEXT_CHARS + 1)
    const hugeDraftRes = await dispatchStateRequest(
      req("gate-check-mechanical", { params: { draftId: "draft_big" } }),
      d,
      async () => [makeDraft({ id: "draft_big", content: huge })],
    )
    expect(hugeDraftRes.ok).toBe(false)

    const hugeChapRes = await dispatchStateRequest(
      req("gate-check-mechanical", { params: { chapter: 1 } }),
      makeDeps({ readFileText: async () => huge }),
      defaultFallbackDrafts,
    )
    expect(hugeChapRes.ok).toBe(false)

    const gateSpy = vi.fn(async () => ({
      verdict: "mechanical_pass_pending_semantic",
      blockingGate: null,
      workflowHint: "ok",
    }) as unknown as MechanicalGateAnyReport)
    const blankGenreRes = await dispatchStateRequest(
      req("gate-check-mechanical", { params: { text: "短正文", genre: "   " } }),
      makeDeps({ runMechanicalGate: gateSpy }),
      defaultFallbackDrafts,
    )
    expect(blankGenreRes.ok).toBe(true)
    expect(gateSpy).toHaveBeenCalledWith(expect.objectContaining({ genre: undefined }))

    // 6. audit-longform-health 回调 loadStatus 覆盖匿名箭头函数
    mockedFns.runAuditLongformHealth.mockImplementationOnce(
      async (pp: string, _p: Record<string, unknown>, extra: { loadStatus: (path: string) => Promise<unknown> }) => {
        const st = await extra.loadStatus(pp)
        return { healthy: true, st }
      },
    )
    const healthRes = await dispatchStateRequest(req("audit-longform-health"), d, defaultFallbackDrafts)
    expect(healthRes.ok).toBe(true)

    // 7. workflow-next / director-commit-phase 省略 params 且透传完整 directorCheckDeps + draft-record-review 无 callerProfile
    const fullDirectorDeps: NonNullable<StateBridgeDeps["directorCheckDeps"]> = {
      hasPersistedDirectorState: async () => true,
      loadDirectorPersisted: async () => ({
        fileVersion: 1,
        state: createDirectorPipeline(),
        ideaInput: { title: "t", genre: "g", coreConflict: "c" },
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
    }
    mockedFns.runWorkflowNext.mockImplementationOnce(
      async (pp: string, _p: Record<string, unknown>, extra: { loadStatus: (path: string) => Promise<unknown> }) => {
        const st = await extra.loadStatus(pp)
        return { step: "context", st }
      },
    )
    const wfRes = await dispatchStateRequest(
      req("workflow-next"),
      makeDeps({ directorCheckDeps: fullDirectorDeps }),
      defaultFallbackDrafts,
    )
    expect(wfRes.ok).toBe(true)
    expect(mockedFns.runWorkflowNext).toHaveBeenCalledWith(
      "/proj",
      {},
      expect.objectContaining({
        hasPersistedDirectorState: fullDirectorDeps.hasPersistedDirectorState,
        loadDirectorPersisted: fullDirectorDeps.loadDirectorPersisted,
        loadWorldBlueprint: fullDirectorDeps.loadWorldBlueprint,
        collectProjectSnapshot: fullDirectorDeps.collectProjectSnapshot,
      }),
    )

    mockedFns.runDirectorCommitPhase.mockResolvedValueOnce({ committed: true })
    const commitRes = await dispatchStateRequest(
      req("director-commit-phase"),
      makeDeps({ directorCheckDeps: fullDirectorDeps }),
      defaultFallbackDrafts,
    )
    expect(commitRes.ok).toBe(true)
    expect(mockedFns.runDirectorCommitPhase).toHaveBeenCalledWith(
      "/proj",
      {},
      expect.objectContaining({
        loadDirectorPersisted: fullDirectorDeps.loadDirectorPersisted,
        loadWorldBlueprint: fullDirectorDeps.loadWorldBlueprint,
        collectProjectSnapshot: fullDirectorDeps.collectProjectSnapshot,
      }),
    )

    mockedFns.runDraftRecordReview.mockResolvedValueOnce({ recorded: true })
    const revNoProfile = await dispatchStateRequest(
      req("draft-record-review", { params: { draftId: "draft_01" } }),
      d,
      defaultFallbackDrafts,
    )
    expect(revNoProfile.ok).toBe(true)
    const revCalls = mockedFns.runDraftRecordReview.mock.calls
    const revOpts = revCalls[revCalls.length - 1]?.[2] as Record<string, unknown>
    expect("callerProfile" in revOpts).toBe(false)
  })

  it("dispatches reference-pack-inspect and reference-pack-search through createMainControlReferenceTools", async () => {
    const d = makeDeps()
    const inspectRes = await dispatchStateRequest(
      req("reference-pack-inspect", { params: {} }),
      d,
      defaultFallbackDrafts,
    )
    expect(inspectRes.ok).toBe(true)
    expect(inspectRes.value).toBeTruthy()

    const searchMissingQuery = await dispatchStateRequest(
      req("reference-pack-search", { params: {} }),
      d,
      defaultFallbackDrafts,
    )
    expect(searchMissingQuery.ok).toBe(false)
  })

  it("dispatches all 12 steward-* ops via injected runStewardOp and triggers onDraftWritten only on write ops", async () => {
    const runStewardOp = vi.fn(async (op: string, projectPath: string, params: Record<string, unknown>) => ({
      op,
      projectPath,
      params,
    }))
    const onDraftWritten = vi.fn()
    const d = makeDeps({ runStewardOp, onDraftWritten })
    const stewardOps: StateRequestPayload["op"][] = [
      "steward-planning-read",
      "steward-planning-write",
      "steward-world-read",
      "steward-world-write",
      "steward-character-read",
      "steward-character-write",
      "steward-review-read",
      "steward-review-write",
      "steward-creative-read",
      "steward-ops-read",
      "steward-ops-write",
      "steward-ui-navigate",
    ]
    for (const op of stewardOps) {
      const res = await dispatchStateRequest(req(op, { params: { action: "test" } }), d, defaultFallbackDrafts)
      expect(res.ok).toBe(true)
    }
    expect(runStewardOp).toHaveBeenCalledTimes(12)
    expect(onDraftWritten).toHaveBeenCalledTimes(5)
  })

  it("dispatches draft-accept, snapshot-commit, and entity-upsert via injected runners and triggers onDraftWritten", async () => {
    const draftAccept = vi.fn(async () => ({ acceptedCount: 1 }))
    const snapshotCommit = vi.fn(async () => ({ committedCount: 1 }))
    const entityUpsert = vi.fn(async () => ({ entityType: "location", name: "青云山" }))
    const onDraftWritten = vi.fn()
    const d = makeDeps({ draftAccept, snapshotCommit, entityUpsert, onDraftWritten })

    const r1 = await dispatchStateRequest(
      req("draft-accept", { params: { acceptAllReady: true } }),
      d,
      defaultFallbackDrafts,
    )
    const r2 = await dispatchStateRequest(
      req("snapshot-commit", { params: { commitAllStaged: true } }),
      d,
      defaultFallbackDrafts,
    )
    const r3 = await dispatchStateRequest(
      req("entity-upsert", { params: { entityType: "location", name: "青云山", summary: "宗门驻地" } }),
      d,
      defaultFallbackDrafts,
    )
    expect(r1).toEqual({ ok: true, value: { acceptedCount: 1 } })
    expect(r2).toEqual({ ok: true, value: { committedCount: 1 } })
    expect(r3).toEqual({ ok: true, value: { entityType: "location", name: "青云山" } })
    expect(onDraftWritten).toHaveBeenCalledTimes(3)
  })

  it("dispatches bulk-seed-planning-graph / chapter-batch-import-verified and all default meta-handler imports", async () => {
    const bulkSeedPlanningGraph = vi.fn(async () => ({ executed: 2 }))
    const chapterBatchImportVerified = vi.fn(async () => ({ importedChapters: [1] }))
    const onDraftWritten = vi.fn()
    const injected = makeDeps({ bulkSeedPlanningGraph, chapterBatchImportVerified, onDraftWritten })
    expect(
      await dispatchStateRequest(req("bulk-seed-planning-graph", { params: { characters: [] } }), injected, defaultFallbackDrafts),
    ).toEqual({ ok: true, value: { executed: 2 } })
    expect(
      await dispatchStateRequest(req("chapter-batch-import-verified", { params: { chapters: [] } }), injected, defaultFallbackDrafts),
    ).toEqual({ ok: true, value: { importedChapters: [1] } })
    expect(onDraftWritten).toHaveBeenCalledTimes(2)

    mockedFns.runWorkflowPrepareChapterBundle.mockResolvedValueOnce({ bundle: 1 })
    mockedFns.runReviewAuditBundle.mockResolvedValueOnce({ audit: 1 })
    mockedFns.runReviewL9Diagnose.mockImplementationOnce(
      async (_pp: string, _p: Record<string, unknown>, extra: { loadStatus: (p: string) => Promise<unknown> }) => ({
        diag: await extra.loadStatus("/proj"),
      }),
    )
    mockedFns.writeChapterDraftDefault.mockResolvedValueOnce({ draftId: "rb-1" })
    mockedFns.runDraftRollbackIfRegressed.mockImplementationOnce(
      async (
        pp: string,
        _p: Record<string, unknown>,
        extra: { writeRollbackDraft: (t: string, rp: { chapterName: string; content: string; parentDraftId: string }) => Promise<unknown> },
      ) => extra.writeRollbackDraft(pp, { chapterName: "第1章", content: "旧", parentDraftId: "d-0" }),
    )
    mockedFns.runSnapshotStageCandidate.mockResolvedValueOnce({ staged: true })
    mockedFns.runDraftAccept.mockResolvedValueOnce({ accepted: 1 })
    mockedFns.runSnapshotCommit.mockResolvedValueOnce({ committed: 1 })
    mockedFns.runEntityUpsert.mockResolvedValueOnce({ entity: true })
    mockedFns.runBulkSeedPlanningGraph.mockResolvedValueOnce({ seed: true })
    mockedFns.runChapterBatchImportVerified.mockResolvedValueOnce({ batch: true })

    const fallbackDeps = makeDeps({
      readDraft: async () => makeDraft(),
      runMechanicalGate: async () => ({} as MechanicalGateAnyReport),
      onDraftWritten,
    })
    for (const op of [
      "workflow-prepare-chapter-bundle",
      "review-audit-bundle",
      "review-l9-diagnose",
      "draft-rollback-if-regressed",
      "snapshot-stage-candidate",
      "draft-accept",
      "snapshot-commit",
      "entity-upsert",
      "bulk-seed-planning-graph",
      "chapter-batch-import-verified",
    ] as StateRequestPayload["op"][]) {
      const r = await dispatchStateRequest(req(op, { params: {} }), fallbackDeps, defaultFallbackDrafts)
      expect(r.ok).toBe(true)
    }
    const creativeRes = await dispatchStateRequest(
      req("steward-creative-write" as StateRequestPayload["op"], { params: { action: "update_style_config" } }),
      makeDeps({ runStewardOp: async () => ({ ok: true }) }),
      defaultFallbackDrafts,
    )
    expect(creativeRes.ok).toBe(true)
    expect(mockedFns.writeChapterDraftDefault).toHaveBeenCalledTimes(1)
  })

  it("covers state-bridge-meta-handlers optional deps/params fallback branches", async () => {
    const minimalDeps = makeDeps()
    mockedFns.runReviewL9Diagnose.mockResolvedValueOnce({ diag: true })
    mockedFns.runDraftRollbackIfRegressed.mockResolvedValueOnce({ rolledBack: false })
    mockedFns.runDraftAccept.mockResolvedValueOnce({ accepted: 1 })
    mockedFns.runEntityUpsert.mockResolvedValueOnce({ ok: true })

    expect((await dispatchStateRequest(req("review-l9-diagnose"), minimalDeps, defaultFallbackDrafts)).ok).toBe(true)
    expect((await dispatchStateRequest(req("draft-rollback-if-regressed"), minimalDeps, defaultFallbackDrafts)).ok).toBe(true)
    expect((await dispatchStateRequest(req("draft-accept"), minimalDeps, defaultFallbackDrafts)).ok).toBe(true)
    expect((await dispatchStateRequest(req("entity-upsert"), minimalDeps, defaultFallbackDrafts)).ok).toBe(true)

    const acceptCalls = mockedFns.runDraftAccept.mock.calls
    const acceptThirdArg = acceptCalls[acceptCalls.length - 1]?.[2] as Record<string, unknown>
    expect("readDraft" in acceptThirdArg).toBe(false)
    const rollbackCalls = mockedFns.runDraftRollbackIfRegressed.mock.calls
    const rollbackThirdArg = rollbackCalls[rollbackCalls.length - 1]?.[2] as Record<string, unknown>
    expect("runMechanicalGate" in rollbackThirdArg).toBe(false)
  })

  it("records pipeline telemetry on draft/gate/review/patch/commit ops and never blocks on telemetry errors", async () => {
    const telemetrySpy = vi.fn(
      async (
        _projectPath: string,
        _input: { stage: string; outcome: string; blockingGates?: string[] },
      ) => undefined,
    )
    const d = makeDeps({
      recordPipelineTelemetry: telemetrySpy,
      writeChapterDraft: async () => ({ draftId: "draft-ch12-r1", chapterNumber: 12 }),
      runMechanicalGate: async () => ({
        passed: false,
        p0Count: 1,
        blockingCodes: ["era_anachronism_hit"],
      }) as never,
      draftPatch: async () => ({ newDraftId: "draft-ch12-r2" }),
      draftRecordReview: async () => ({ passed: true, verdict: "pass" }),
      draftAccept: async () => ({ accepted: 1, chapterNumber: 12 }),
    })

    await dispatchStateRequest(
      req("draft-write", { params: { chapterNumber: 12, content: "test" } }),
      d,
      defaultFallbackDrafts,
    )
    await dispatchStateRequest(
      req("gate-check-mechanical", { params: { text: "body", chapterNumber: 12 } }),
      d,
      defaultFallbackDrafts,
    )
    await dispatchStateRequest(
      req("draft-patch", { params: { draftId: "draft-ch12-r1", chapterNumber: 12 } }),
      d,
      defaultFallbackDrafts,
    )
    await dispatchStateRequest(
      req("draft-record-review", { params: { draftId: "draft-ch12-r2", chapterNumber: 12 } }),
      d,
      defaultFallbackDrafts,
    )
    await dispatchStateRequest(
      req("draft-accept", { params: { draftId: "draft-ch12-r2", chapterNumber: 12 } }),
      d,
      defaultFallbackDrafts,
    )

    expect(telemetrySpy).toHaveBeenCalledTimes(5)
    expect(telemetrySpy.mock.calls.map((c) => c[1].stage)).toEqual([
      "draft",
      "gate",
      "patch",
      "blind_review",
      "commit",
    ])
    expect(telemetrySpy.mock.calls[1]?.[1].outcome).toBe("fail")
    expect(telemetrySpy.mock.calls[1]?.[1].blockingGates).toEqual([
      "era_anachronism_hit",
    ])

    // 遥测写入失败绝不阻断主 MCP 响应
    const failingTelemetryDeps = makeDeps({
      recordPipelineTelemetry: async () => {
        throw new Error("disk full")
      },
      writeChapterDraft: async () => ({ draftId: "draft-ch13-r1", chapterNumber: 13 }),
    })
    const okDespiteTelemetryFailure = await dispatchStateRequest(
      req("draft-write", { params: { chapterNumber: 13, content: "test" } }),
      failingTelemetryDeps,
      defaultFallbackDrafts,
    )
    expect(okDespiteTelemetryFailure.ok).toBe(true)
  })
})
