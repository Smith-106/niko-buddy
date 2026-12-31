// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { SubplotBoardStore } from "@/lib/novel/canon"
import type { ArchiveStaleDraftsReport, ChapterSnapshot, SnapshotHistoryEntry } from "@/lib/novel/chapter"
import type { CharacterStateStore, EncounterMatrixStore } from "@/lib/novel/character"
import type { AssertLeaseWritableResult, ChapterDraft, NovelSessionStatus } from "@/lib/novel/control-plane"
import type { OutlineModel, StoryCompass } from "@/lib/novel/director"
import type { ForeshadowingStore, ResourceLedgerStore } from "@/lib/novel/memory"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import type { MechanicalGateCompactReport, MechanicalGateIssue, MechanicalGateReport } from "./mechanical-gate"
import type { StagedSnapshotSummary } from "./snapshot-staging-tool"

const defaultWiringMocks = vi.hoisted(() => ({
  listStagedSnapshots: vi.fn(async (..._args: unknown[]) => [] as StagedSnapshotSummary[]),
  runSnapshotStageCandidate: vi.fn(async (..._args: unknown[]) => ({ staged: true })),
  removeStagedSnapshot: vi.fn(async (..._args: unknown[]) => {}),
  runDraftAccept: vi.fn(async (..._args: unknown[]) => ({ acceptedCount: 1 })),
  runSnapshotCommit: vi.fn(async (..._args: unknown[]) => ({ committedCount: 1 })),
  deleteChapterSnapshots: vi.fn(async (..._args: unknown[]) => {}),
  restoreSnapshotHistory: vi.fn(async (..._args: unknown[]) => {}),
  archiveStaleChapterDrafts: vi.fn(async (..._args: unknown[]): Promise<ArchiveStaleDraftsReport> => ({
    archivedIds: ["draft_old_1"],
    keptIds: ["draft_ch12_v2"],
    protectedReadyIds: [],
    skippedIds: [],
    auditRecords: [],
  })),
  reconcileArchivedDraftsInStatus: vi.fn(async (..._args: unknown[]) => {}),
  withProjectLock: vi.fn(async <T>(_pp: string, fn: () => Promise<T>) => fn()),
  listScopeFiles: vi.fn(async (..._args: unknown[]) => [] as Array<{ name: string; path: string }>),
  runMechanicalGateForMcp: vi.fn(),
  runReviewL9Diagnose: vi.fn(),
  enforceRemasterCommitGatesIfEnabled: vi.fn(async (..._args: unknown[]) => {}),
}))

vi.mock("./snapshot-staging-tool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./snapshot-staging-tool")>()
  return {
    ...actual,
    listStagedSnapshots: (...args: Parameters<typeof actual.listStagedSnapshots>) =>
      defaultWiringMocks.listStagedSnapshots(...args),
    runSnapshotStageCandidate: (...args: Parameters<typeof actual.runSnapshotStageCandidate>) =>
      defaultWiringMocks.runSnapshotStageCandidate(...args),
    removeStagedSnapshot: (...args: Parameters<typeof actual.removeStagedSnapshot>) =>
      defaultWiringMocks.removeStagedSnapshot(...args),
  }
})

vi.mock("./formal-commit-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./formal-commit-tools")>()
  return {
    ...actual,
    runDraftAccept: (...args: Parameters<typeof actual.runDraftAccept>) =>
      defaultWiringMocks.runDraftAccept(...args),
    runSnapshotCommit: (...args: Parameters<typeof actual.runSnapshotCommit>) =>
      defaultWiringMocks.runSnapshotCommit(...args),
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    deleteChapterSnapshots: (...args: Parameters<typeof actual.deleteChapterSnapshots>) =>
      defaultWiringMocks.deleteChapterSnapshots(...args),
    restoreSnapshotHistory: (...args: Parameters<typeof actual.restoreSnapshotHistory>) =>
      defaultWiringMocks.restoreSnapshotHistory(...args),
    archiveStaleChapterDrafts: (...args: Parameters<typeof actual.archiveStaleChapterDrafts>) =>
      defaultWiringMocks.archiveStaleChapterDrafts(...args),
  }
})

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    reconcileArchivedDraftsInStatus: (
      ...args: Parameters<typeof actual.reconcileArchivedDraftsInStatus>
    ) => defaultWiringMocks.reconcileArchivedDraftsInStatus(...args),
    withProjectLock: <T>(pp: string, fn: () => Promise<T>) =>
      defaultWiringMocks.withProjectLock(pp, fn),
  }
})

vi.mock("@/lib/novel/tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/tools")>()
  return {
    ...actual,
    listScopeFiles: (...args: Parameters<typeof actual.listScopeFiles>) =>
      defaultWiringMocks.listScopeFiles(...args),
  }
})

vi.mock("./mechanical-gate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mechanical-gate")>()
  return {
    ...actual,
    runMechanicalGateForMcp: (...args: Parameters<typeof actual.runMechanicalGateForMcp>) =>
      defaultWiringMocks.runMechanicalGateForMcp(...args),
  }
})

vi.mock("./l9-diagnose-tool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./l9-diagnose-tool")>()
  return {
    ...actual,
    runReviewL9Diagnose: (...args: Parameters<typeof actual.runReviewL9Diagnose>) =>
      defaultWiringMocks.runReviewL9Diagnose(...args),
  }
})

vi.mock("./remaster-commit-gate-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./remaster-commit-gate-helpers")>()
  return {
    ...actual,
    enforceRemasterCommitGatesIfEnabled: (
      ...args: Parameters<typeof actual.enforceRemasterCommitGatesIfEnabled>
    ) => defaultWiringMocks.enforceRemasterCommitGatesIfEnabled(...args),
  }
})

import {
  runBatchPrepareVolumePack,
  runChapterCommitBundle,
  runReviewCompareRevisions,
  type BatchPrepareVolumePackDeps,
  type ChapterCommitBundleDeps,
  type ReviewCompareRevisionsDeps,
} from "./batch-primitives-tools"

const PROJECT = "/books/demo-novel"

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "draft_ch12_v2",
    chapterName: "第12章 破阵.md",
    content: "寒风卷过石阶，林墨收剑入鞘。\n\n远处传来钟声，试炼落幕。",
    createdAt: 1_700_000_012_000,
    status: "draft",
    revisionRound: 2,
    adoptionGate: { status: "passed" },
    ...overrides,
  }
}

function makeCommitFixture(overrides: Partial<ChapterCommitBundleDeps> = {}) {
  const draft = makeDraft()
  const draftFilePath = `${PROJECT}/.qm-drafts/${draft.id}.md`
  const state = {
    charStore: {
      characters: [
        {
          characterName: "林墨",
          currentLocation: "外门广场",
          status: "轻伤",
          equipment: ["青霜剑"],
          abilities: ["流云步"],
          relationships: { 苏清: "同伴" },
          lastUpdatedChapter: 11,
          lastUpdatedAt: "2026-12-27T00:00:00.000Z",
          lastSeenChapter: 11,
          isAlive: true,
          source: "manual" as const,
        },
        {
          characterName: "ZhaoYi",
          currentLocation: "山门",
          status: "待命",
          equipment: ["铁枪"],
          abilities: ["横扫"],
          relationships: {},
          lastUpdatedChapter: 10,
          lastUpdatedAt: "2026-12-27T00:00:00.000Z",
          lastSeenChapter: 10,
          isAlive: true,
          source: "mcp" as const,
        },
      ],
      lastUpdated: "2026-12-27T00:00:00.000Z",
    } as CharacterStateStore,
    fsStore: {
      items: [
        {
          id: "fs_jade_seal",
          name: "古玉印记",
          description: "掌心微光",
          status: "planted" as const,
          plantedChapter: 3,
          advancedChapters: [7],
          relatedCharacters: ["林墨"],
          relatedEvents: [],
          notes: "",
          source: "manual" as const,
        },
        {
          id: "fs_abandoned_old",
          name: "废弃旧线",
          description: "早已放弃",
          status: "abandoned" as const,
          plantedChapter: 1,
          advancedChapters: [],
          relatedCharacters: [],
          relatedEvents: [],
          notes: "",
          source: "mcp" as const,
        },
      ],
      lastUpdated: "2026-12-27T00:00:00.000Z",
    } as ForeshadowingStore,
    subStore: {
      items: [
        {
          id: "sp_sect_trial",
          title: "外门大比暗流",
          status: "active" as const,
          startChapter: 8,
          lastSeenChapter: 11,
          targetResolutionChapter: 15,
          relatedCharacters: ["林墨"],
          summary: "长老暗改抽签",
          progress: ["Ch11: 发现暗格"],
          notes: "",
        },
      ],
      lastUpdated: "2026-12-27T00:00:00.000Z",
    } as SubplotBoardStore,
    compass: {
      endingDirection: "远行中州",
      openThreads: ["外门大比暗流"],
      estimatedScale: "4-6 卷",
      finalVolumeDeclared: false,
      lastUpdated: "2026-12-27T00:00:00.000Z",
    } as StoryCompass,
    status: {
      schema_version: "1",
      session_id: "sess_ch12",
      source: "deep_chapter_generation",
      status: "running",
      created_at: "2026-12-27T00:00:00.000Z",
      updated_at: "2026-12-27T00:00:00.000Z",
    } as unknown as NovelSessionStatus,
    encounterMatrix: { edges: [], lastUpdated: "" } as EncounterMatrixStore,
    resourceLedger: { entries: [], lastUpdated: "" } as ResourceLedgerStore,
    stagedSnapshots: [] as StagedSnapshotSummary[],
    files: new Map<string, string>([[draftFilePath, `status: draft\n\n${draft.content}`]]),
  }

  const deps: ChapterCommitBundleDeps = {
    listDrafts: vi.fn(async () => [draft]),
    readDraft: vi.fn(async (_pp, id) => (id === draft.id ? draft : null)),
    resolveAdoptionTarget: vi.fn(async () => `${PROJECT}/chapters/第12章 破阵.md`),
    listStagedSnapshots: vi.fn(async () => [...state.stagedSnapshots]),
    runDraftAccept: vi.fn(async () => {
      state.files.set(`${PROJECT}/chapters/第12章 破阵.md`, draft.content)
      return { acceptedCount: 1 }
    }),
    runSnapshotStageCandidate: vi.fn(async () => ({ staged: true })),
    runSnapshotCommit: vi.fn(async () => ({ committedCount: 1 })),
    loadCharacterStates: vi.fn(async () => JSON.parse(JSON.stringify(state.charStore)) as CharacterStateStore),
    saveCharacterStates: vi.fn(async (_pp, next) => {
      state.charStore = JSON.parse(JSON.stringify(next)) as CharacterStateStore
    }),
    loadForeshadowingTracker: vi.fn(async () => JSON.parse(JSON.stringify(state.fsStore)) as ForeshadowingStore),
    saveForeshadowingTracker: vi.fn(async (_pp, next) => {
      state.fsStore = JSON.parse(JSON.stringify(next)) as ForeshadowingStore
    }),
    loadSubplotBoard: vi.fn(async () => JSON.parse(JSON.stringify(state.subStore)) as SubplotBoardStore),
    saveSubplotBoard: vi.fn(async (_pp, next) => {
      state.subStore = JSON.parse(JSON.stringify(next)) as SubplotBoardStore
    }),
    loadStoryCompass: vi.fn(async () => JSON.parse(JSON.stringify(state.compass)) as StoryCompass),
    saveStoryCompass: vi.fn(async (_pp, next) => {
      state.compass = JSON.parse(JSON.stringify(next)) as StoryCompass
    }),
    loadStatus: vi.fn(async () => JSON.parse(JSON.stringify(state.status)) as NovelSessionStatus),
    saveStatus: vi.fn(async (_pp, next) => {
      state.status = JSON.parse(JSON.stringify(next)) as NovelSessionStatus
    }),
    loadEncounterMatrix: vi.fn(async () => JSON.parse(JSON.stringify(state.encounterMatrix)) as EncounterMatrixStore),
    saveEncounterMatrix: vi.fn(async (_pp, next) => {
      state.encounterMatrix = JSON.parse(JSON.stringify(next)) as EncounterMatrixStore
    }),
    loadResourceLedger: vi.fn(async () => JSON.parse(JSON.stringify(state.resourceLedger)) as ResourceLedgerStore),
    saveResourceLedger: vi.fn(async (_pp, next) => {
      state.resourceLedger = JSON.parse(JSON.stringify(next)) as ResourceLedgerStore
    }),
    loadSnapshot: vi.fn(async () => null as ChapterSnapshot | null),
    listSnapshotHistory: vi.fn(async () => [] as SnapshotHistoryEntry[]),
    deleteChapterSnapshots: vi.fn(async () => {}),
    restoreSnapshotHistory: vi.fn(async () => {}),
    removeStagedSnapshot: vi.fn(async () => {}),
    archiveStaleDrafts: vi.fn(async () => ({
      archivedIds: [],
      keptIds: [draft.id],
      protectedReadyIds: [],
      skippedIds: [],
      auditRecords: [],
    })),
    reconcileArchivedDrafts: vi.fn(async () => {}),
    readFileText: vi.fn(async (p: string) => {
      const hit = state.files.get(p)
      if (hit === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
      return hit
    }),
    writeFileText: vi.fn(async (p: string, c: string) => {
      state.files.set(p, c)
    }),
    deleteFile: vi.fn(async (p: string) => {
      state.files.delete(p)
    }),
    listDirectory: vi.fn(async () => []),
    assertLease: vi.fn(async (_pp, input): Promise<AssertLeaseWritableResult> => ({
      ok: true,
      leaseEnforced: false,
      resource: input.resource,
    })),
    withLock: vi.fn(async (_pp, fn) => fn()),
    now: () => "2026-12-28T12:00:00.000Z",
    ...overrides,
  }
  return { deps, state, draft }
}

function makeCompactGate(opts: {
  verdict?: MechanicalGateCompactReport["verdict"]
  blockingGate?: MechanicalGateCompactReport["blockingGate"]
  p0Errors?: number
  p0Warnings?: number
  p1Errors?: number
  p1Warnings?: number
  slopPenalty?: number
  issues?: MechanicalGateIssue[]
  paraSd?: number
} = {}): MechanicalGateCompactReport {
  const verdict = opts.verdict ?? "mechanical_pass_pending_semantic"
  return {
    detailLevel: "compact",
    mechanicalOnly: true,
    semanticReviewCompleted: false,
    verdict,
    blockingGate: opts.blockingGate ?? null,
    chapterNumber: 12,
    genre: "xianxia",
    bodySha256: "sha",
    exclamationSplit: {
      narrationExclamations: 0,
      dialogueExclamations: 0,
      narrationChars: 100,
      dialogueChars: 0,
      narrationPerK: 0,
      dialoguePerK: 0,
      narrationExceeded: false,
      dialogueExceeded: false,
      warnings: [],
    },
    paragraphRhythm: opts.paraSd !== undefined
      ? {
          enabled: true,
          paragraphCount: 2,
          totalNonWhitespaceChars: 40,
          meanParaChars: 20,
          paraSd: opts.paraSd,
          minParaChars: 10,
          maxNonDialogueParaChars: 30,
          consecutiveShortRuns: [],
          h11Violations: [],
          findings: [],
        }
      : undefined,
    bodyStats: {
      rawChars: 100,
      bodyChars: 100,
      nonWhitespaceChars: 90,
      lineCount: 2,
      lengthSpec: { targetChars: 3000, minChars: 1800, draftMaxChars: 5500, maxOutputTokens: 8192 },
      lengthStatus: "ok",
    },
    summary: {
      verdict,
      blockingGate: opts.blockingGate ?? null,
      p0ErrorCount: opts.p0Errors ?? 0,
      p0WarningCount: opts.p0Warnings ?? 0,
      p1ErrorCount: opts.p1Errors ?? 0,
      p1WarningCount: opts.p1Warnings ?? 0,
      p2Status: "pending",
      nextAction: "proceed_to_p2_semantic_review",
    },
    issues: opts.issues ?? [],
    issuesTotalCount: (opts.issues ?? []).length,
    issuesFilteredCount: 0,
    issuesTruncated: false,
    issueCategorySummary: {},
    pinpointHits: [],
    pinpointTotalCount: 0,
    pinpointTruncated: false,
    metricsSummary: {
      slopPenalty: opts.slopPenalty ?? 0,
      slopClassification: "clean",
      cavityPatternPenalty: 0,
      humanizerCavityScore: 0,
      overCorrectionFlagCount: 0,
      repeatedActionCount: 0,
      chorusHitCount: 0,
      silentStretchCount: 0,
      statisticalWarningCount: 0,
      avoidWordHitCount: 0,
      bookRulesLoaded: true,
      bookRulesVerdict: "comply",
      bookRulesFindingCount: 0,
    },
    workflowHint: "ok",
    meta: { llmCalls: 0, diskWrites: 0, note: "mock" },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("batch-primitives-tools coverage: chapter.commit_bundle", () => {
  it("rejects all invalid commit_bundle parameter shapes and ledger patch schemas", async () => {
    const { deps } = makeCommitFixture()

    // chapterNumber 边界
    for (const badCh of ["12", 1.5, 0, -2, 100_001]) {
      await expect(runChapterCommitBundle(PROJECT, { chapterNumber: badCh }, deps)).rejects.toThrow("正整数")
    }

    // inline snapshot 校验
    for (const badSnap of [null, "text", [], 123]) {
      await expect(runChapterCommitBundle(PROJECT, { chapterNumber: 12, snapshot: badSnap }, deps)).rejects.toThrow("JSON 对象")
    }
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, snapshot: { summary: "   ", events: [] } }, deps),
    ).rejects.toThrow("缺少有效记忆信号字段")

    // optional object arrays 校验
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, characterStateUpdates: "not-array" }, deps),
    ).rejects.toThrow("必须是数组")
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, characterStateUpdates: [null] }, deps),
    ).rejects.toThrow("characterStateUpdates[0] 必须是对象")
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, characterStateUpdates: [{ characterName: "   " }] }, deps),
    ).rejects.toThrow("非空 characterName")
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, characterStateUpdates: [{ characterName: "林墨", equipment: [123] }] },
        deps,
      ),
    ).rejects.toThrow("equipment 必须是字符串数组")
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, characterStateUpdates: [{ characterName: "林墨", abilities: "流云步" }] },
        deps,
      ),
    ).rejects.toThrow("abilities 必须是字符串数组")
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, characterStateUpdates: [{ characterName: "林墨", relationships: [] }] },
        deps,
      ),
    ).rejects.toThrow("relationships 必须是对象")

    // foreshadowingUpdates / subplotUpdates 非法 status
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, foreshadowingUpdates: [{ name: "伏笔", status: "bogus" }] },
        deps,
      ),
    ).rejects.toThrow("foreshadowingUpdates[0].status 非法")
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, subplotUpdates: [{ title: "支线", status: 999 }] },
        deps,
      ),
    ).rejects.toThrow("subplotUpdates[0].status 非法")

    // compassUpdate 校验全分支
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, compassUpdate: "bad" }, deps),
    ).rejects.toThrow("compassUpdate 必须是对象")
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, compassUpdate: { endingDirection: 123 } }, deps),
    ).rejects.toThrow("endingDirection 必须是字符串")
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, compassUpdate: { estimatedScale: false } }, deps),
    ).rejects.toThrow("estimatedScale 必须是字符串")
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, compassUpdate: { resolvedThreads: [1] } }, deps),
    ).rejects.toThrow("resolvedThreads 必须是字符串数组")
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, compassUpdate: { newThreads: "str" } }, deps),
    ).rejects.toThrow("newThreads 必须是字符串数组")

    // remasterMode / campaignId 校验
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, remasterMode: "yes" }, deps),
    ).rejects.toThrow("remasterMode")
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, campaignId: "bad\nid" }, deps),
    ).rejects.toThrow("campaignId")
  })

  it("handles draft resolution errors, gate statuses, auto-selection sorting, saved check, and force override", async () => {
    const { deps } = makeCommitFixture()

    // draftId 非法格式 / 未找到 / 章号不匹配
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, draftId: "../escape" }, deps),
    ).rejects.toThrow("INVALID_DRAFT_ID")
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, draftId: "draft_missing" }, deps),
    ).rejects.toThrow("DRAFT_NOT_FOUND")
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, draftId: "draft_ch13" },
        {
          ...deps,
          readDraft: vi.fn(async () => makeDraft({ id: "draft_ch13", chapterName: "第13章 错章.md" })),
        },
      ),
    ).rejects.toThrow("CHAPTER_MISMATCH")

    // 已保存草稿不可重复提交
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, draftId: "draft_saved" },
        {
          ...deps,
          readDraft: vi.fn(async () => makeDraft({ id: "draft_saved", status: "saved" })),
        },
      ),
    ).rejects.toThrow("DRAFT_ALREADY_SAVED")

    // 无章号文件名放行 + partial 门控在无 force 时拒绝，有 force 时放行
    const partialDraft = makeDraft({
      id: "draft_unnumbered",
      chapterName: "番外草稿.md",
      partial: true,
    })
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, draftId: partialDraft.id, dryRun: true },
        { ...deps, readDraft: vi.fn(async () => partialDraft) },
      ),
    ).rejects.toThrow("partial")

    const forcedPartial = await runChapterCommitBundle(
      PROJECT,
      { chapterNumber: 12, draftId: partialDraft.id, force: true, dryRun: true, commitSnapshot: false },
      { ...deps, readDraft: vi.fn(async () => partialDraft) },
    )
    expect(forcedPartial.ok).toBe(true)
    expect(forcedPartial.stepsPlanned).toEqual(["draft.accept"])

    // adoptionGate.status === "partial" 也被识别为 partial
    const partialGateDraft = makeDraft({
      id: "draft_pg",
      adoptionGate: { status: "partial" },
    })
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, draftId: partialGateDraft.id, dryRun: true },
        { ...deps, readDraft: vi.fn(async () => partialGateDraft) },
      ),
    ).rejects.toThrow("partial")

    // 未指定 draftId：无候选报错；多候选按 passed 优先 + createdAt 降序（含 manual 无 gate 视为 passed）
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, dryRun: true }, { ...deps, listDrafts: vi.fn(async () => []) }),
    ).rejects.toThrow("未找到第 12 章的待采纳草稿")

    const manualOlder = makeDraft({
      id: "draft_manual_old",
      adoptionGate: undefined,
      sourceConversationId: "manual",
      createdAt: 100,
    })
    const passedNewer = makeDraft({
      id: "draft_passed_new",
      adoptionGate: { status: "passed" },
      createdAt: 200,
    })
    const unassessedNewest = makeDraft({
      id: "draft_unassessed_newest",
      adoptionGate: undefined,
      sourceConversationId: "conv_1",
      createdAt: 300,
    })
    const autoPicked = await runChapterCommitBundle(
      PROJECT,
      { chapterNumber: 12, dryRun: true, draftId: "   ", expectedSha256: "   " },
      { ...deps, listDrafts: vi.fn(async () => [unassessedNewest, manualOlder, passedNewer]) },
    )
    expect(autoPicked.draftId).toBe("draft_passed_new")
    expect(autoPicked.warnings.some((w) => w.includes("跳过 snapshot.commit"))).toBe(true)
  })

  it("handles dryRun with staged snapshot, archiveStaleDrafts, and store-backed ledger validation", async () => {
    const { deps, state } = makeCommitFixture()
    state.stagedSnapshots.push({
      chapterNumber: 12,
      path: `${PROJECT}/.novel/staging/snapshots/ch-12.json`,
      stagedAt: "2026-12-28T11:00:00.000Z",
      sha256: "staged-sha",
      summaryPreview: "staged",
      rawSnapshotJson: JSON.stringify({ events: ["e1"] }),
    })

    const shaUpper = (await computeCheckpointDigest(makeDraft().content)).toUpperCase()
    const res = await runChapterCommitBundle(
      PROJECT,
      {
        chapterNumber: 12,
        expectedSha256: shaUpper,
        dryRun: true,
        archiveStaleDrafts: true,
        // 按 name / title 匹配已有条目 + 同批新建后再用同一 id 更新
        foreshadowingUpdates: [
          { name: "古玉印记", status: "advanced" },
          { id: "fs_batch_new", name: "新伏笔", status: "planted" },
          { id: "fs_batch_new", status: "advanced" },
        ],
        subplotUpdates: [
          { title: "外门大比暗流", status: "paused" },
          { id: "sp_batch_new", title: "新支线", status: "proposed" },
          { id: "sp_batch_new", status: "active" },
        ],
      },
      deps,
    )
    expect(res.ok).toBe(true)
    expect(res.stepsPlanned).toEqual([
      "draft.accept",
      "snapshot.commit",
      "ledger.foreshadowing",
      "ledger.subplots",
      "draft.archive_stale",
    ])
    expect(res.warnings).toEqual([])
  })

  it("merges new/existing characters, foreshadowings (including abandoned), subplots, skips snapshot, checks canon lease, and runs remaster gates", async () => {
    const { deps, state } = makeCommitFixture()

    // 1) canon 租约冲突时直接阻断
    const canonConflictDeps = makeCommitFixture({
      assertLease: vi.fn(async (_pp, input): Promise<AssertLeaseWritableResult> => {
        if (input.resource === "canon") {
          return {
            ok: false,
            code: "LEASE_CONFLICT",
            resource: "canon",
            activeLease: {
              resource: "canon",
              holder: "other-writer",
              etag: "etag-other",
              acquiredAt: 1,
              renewedAt: 1,
              expiresAt: 9999999999999,
              revision: 1,
            },
          }
        }
        return { ok: true, leaseEnforced: true, resource: input.resource }
      }),
    }).deps
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, snapshot: { events: ["大战"] } },
        canonConflictDeps,
      ),
    ).rejects.toThrow("LEASE_CONFLICT")

    // 2) commitSnapshot: true 但无 inline/staged -> warning + 全台账新建与合并全分支
    const res = await runChapterCommitBundle(
      PROJECT,
      {
        chapterNumber: 12,
        commitSnapshot: true,
        remasterMode: true,
        campaignId: "camp_2026",
        archiveStaleDrafts: true,
        characterStateUpdates: [
          // 已有 manual 角色，省略 equipment/abilities/relationships/lastSeenChapter 保留原值
          { characterName: "林墨", status: "痊愈" },
          // 已有 mcp 角色大小写不敏感匹配，更新 relationships/equipment/abilities/lastSeenChapter
          {
            characterName: "zhaoyi",
            equipment: ["长枪"],
            abilities: ["破军"],
            relationships: { 林墨: "盟友" },
            lastSeenChapter: 12,
          },
          // 全新角色
          { characterName: "  沈清秋  ", currentLocation: "丹房", status: "闭关" },
        ],
        foreshadowingUpdates: [
          // 按 name 匹配已有 manual 伏笔并标记 abandoned（触发 markAbandoned）
          { name: "古玉印记", status: "abandoned" },
          // 已经 abandoned 的伏笔再次设 abandoned（不重复触发 markAbandoned）
          { id: "fs_abandoned_old", status: "abandoned" },
          // 新建伏笔（自动生成 id，缺省字段）
          { name: "北境异象" },
          // 新建伏笔（自定义 id + 完整数组字段）
          {
            id: "fs_custom",
            name: "古宗遗诏",
            description: "残卷线索",
            status: "resolved",
            plantedChapter: 5,
            advancedChapters: [9],
            relatedCharacters: ["林墨"],
            relatedEvents: ["破阵"],
            notes: "重要",
            resolvedChapter: 12,
          },
        ],
        subplotUpdates: [
          // 按 title 匹配已有支线，重复 progressEntry 去重
          { title: "外门大比暗流", progressEntry: "Ch11: 发现暗格" },
          // 带 progress 覆盖 + 新 progressEntry
          { id: "sp_sect_trial", progress: ["Ch12: 新进展"], progressEntry: "Ch12: 尾声", lastSeenChapter: 12 },
          // 新建支线（仅 progressEntry，自动 id）
          { title: "丹房秘闻", progressEntry: "Ch12: 初见丹方" },
          // 新建支线（无 progress/progressEntry，自定义 id + 全可选字段）
          {
            id: "sp_custom",
            title: "中州试炼",
            status: "proposed",
            startChapter: 12,
            lastSeenChapter: 12,
            relatedCharacters: ["林墨"],
            summary: "准备启程",
            notes: "铺垫",
            resolvedChapter: 20,
            targetResolutionChapter: 18,
            abandoned: false,
          },
          // 新建支线（带 progress 数组）
          { title: "灵石矿脉", progress: ["发现矿口"] },
        ],
      },
      {
        ...deps,
        // archiveStaleDrafts 抛错 -> 降级返回 null 并写 warning，整体仍 ok
        archiveStaleDrafts: vi.fn(async () => {
          throw new Error("ARCHIVE_IO_ERR")
        }),
        listDirectory: undefined,
      },
    )

    expect(res.ok).toBe(true)
    expect(res.archivedStale).toBeUndefined()
    expect(res.warnings.some((w) => w.includes("跳过 snapshot.commit"))).toBe(true)
    expect(res.warnings.some((w) => w.includes("旧草稿归档失败"))).toBe(true)
    expect(defaultWiringMocks.enforceRemasterCommitGatesIfEnabled).toHaveBeenCalledWith(
      expect.objectContaining({
        chapterNumber: 12,
        remasterMode: true,
        campaignId: "camp_2026",
      }),
    )

    // 验证角色合并结果
    const linmo = state.charStore.characters.find((c) => c.characterName === "林墨")
    expect(linmo?.source).toBe("manual")
    expect(linmo?.equipment).toEqual(["青霜剑"])
    expect(linmo?.lastSeenChapter).toBe(12)
    const zhao = state.charStore.characters.find((c) => c.characterName === "ZhaoYi")
    expect(zhao?.source).toBe("mcp")
    expect(zhao?.relationships).toEqual({ 林墨: "盟友" })
    const shen = state.charStore.characters.find((c) => c.characterName === "沈清秋")
    expect(shen?.source).toBe("mcp")
    expect(shen?.currentLocation).toBe("丹房")

    // 验证伏笔合并结果
    const jade = state.fsStore.items.find((f) => f.id === "fs_jade_seal")
    expect(jade?.status).toBe("abandoned")
    expect(jade?.source).toBe("manual")
    expect(state.fsStore.items.find((f) => f.name === "北境异象")?.id).toMatch(/^fs_ch12_/)
    expect(state.fsStore.items.find((f) => f.id === "fs_custom")?.resolvedChapter).toBe(12)

    // 验证支线合并结果
    const sect = state.subStore.items.find((s) => s.id === "sp_sect_trial")
    expect(sect?.progress).toEqual(["Ch12: 新进展", "Ch12: 尾声"])
    expect(state.subStore.items.find((s) => s.title === "丹房秘闻")?.progress).toEqual(["Ch12: 初见丹方"])
    expect(state.subStore.items.find((s) => s.id === "sp_custom")?.targetResolutionChapter).toBe(18)
    expect(state.subStore.items.find((s) => s.title === "灵石矿脉")?.progress).toEqual(["发现矿口"])

    // 3) dryRun: false 且 commitSnapshot: false 跳过 staged 查询与 canon 租约；并验证 store 缺省数组与 remasterMode + preExistingStaged 路径
    const sparseFixture = makeCommitFixture({
      loadCharacterStates: vi.fn(async () => ({ lastUpdated: "" }) as unknown as CharacterStateStore),
      loadForeshadowingTracker: vi.fn(async () => ({ lastUpdated: "" }) as unknown as ForeshadowingStore),
      loadSubplotBoard: vi.fn(async () => ({ lastUpdated: "" }) as unknown as SubplotBoardStore),
    })
    const noSnapRes = await runChapterCommitBundle(
      PROJECT,
      {
        chapterNumber: 12,
        commitSnapshot: false,
        characterStateUpdates: [{ characterName: "新角色甲" }],
        foreshadowingUpdates: [{ name: "新伏笔甲" }],
        subplotUpdates: [{ title: "新支线甲" }],
      },
      sparseFixture.deps,
    )
    expect(noSnapRes.ok).toBe(true)
    expect(sparseFixture.deps.listStagedSnapshots).not.toHaveBeenCalled()

    // remasterMode: true 且仅存在 preExistingStaged（无 inlineSnapshot）
    const stagedRemasterFixture = makeCommitFixture()
    stagedRemasterFixture.state.stagedSnapshots.push({
      chapterNumber: 12,
      path: `${PROJECT}/.novel/staging/snapshots/ch-12.json`,
      stagedAt: "2026-12-28T11:00:00.000Z",
      sha256: "staged-remaster",
      summaryPreview: "staged",
      rawSnapshotJson: JSON.stringify({ summary: "暂存快照事实", foreshadowings: [{ name: "旧伏笔", status: "advanced" }] }),
    })
    const remasterStagedRes = await runChapterCommitBundle(
      PROJECT,
      { chapterNumber: 12, remasterMode: true },
      stagedRemasterFixture.deps,
    )
    expect(remasterStagedRes.ok).toBe(true)
    expect(defaultWiringMocks.enforceRemasterCommitGatesIfEnabled).toHaveBeenCalledWith(
      expect.objectContaining({
        chapterNumber: 12,
        remasterMode: true,
        snapshotCandidate: expect.objectContaining({
          factTexts: ["暂存快照事实"],
        }),
      }),
    )
  })

  it("wires defaultCommitBundleDeps helpers (lock, staged snapshot, accept, commit, archival, rollback)", async () => {
    const draft = makeDraft()
    const baseDeps = makeCommitFixture().deps
    defaultWiringMocks.listStagedSnapshots.mockResolvedValueOnce([
      {
        chapterNumber: 12,
        path: `${PROJECT}/.novel/staging/snapshots/ch-12.json`,
        stagedAt: "2026-12-28T11:00:00.000Z",
        sha256: "s1",
        summaryPreview: "s1",
        rawSnapshotJson: JSON.stringify({ summary: "暂存" }),
      },
    ])

    // 1) 成功路径：使用默认 withLock / listStagedSnapshots / runDraftAccept / runSnapshotStageCandidate / runSnapshotCommit / archiveStaleDrafts / reconcileArchivedDrafts / now
    const okRes = await runChapterCommitBundle(
      PROJECT,
      {
        chapterNumber: 12,
        draftId: draft.id,
        archiveStaleDrafts: true,
        remasterMode: true,
        snapshot: { summary: "内联快照" },
      },
      {
        readDraft: baseDeps.readDraft,
        resolveAdoptionTarget: baseDeps.resolveAdoptionTarget,
        loadCharacterStates: baseDeps.loadCharacterStates,
        loadForeshadowingTracker: baseDeps.loadForeshadowingTracker,
        loadSubplotBoard: baseDeps.loadSubplotBoard,
        loadStatus: baseDeps.loadStatus,
        loadEncounterMatrix: baseDeps.loadEncounterMatrix,
        loadResourceLedger: baseDeps.loadResourceLedger,
        loadSnapshot: baseDeps.loadSnapshot,
        listSnapshotHistory: baseDeps.listSnapshotHistory,
        readFileText: baseDeps.readFileText,
        writeFileText: baseDeps.writeFileText,
        deleteFile: baseDeps.deleteFile,
        listDirectory: baseDeps.listDirectory,
        assertLease: baseDeps.assertLease,
      },
    )
    expect(okRes.ok).toBe(true)
    expect(defaultWiringMocks.withProjectLock).toHaveBeenCalledTimes(1)
    expect(defaultWiringMocks.runDraftAccept).toHaveBeenCalledTimes(1)
    expect(defaultWiringMocks.runSnapshotStageCandidate).toHaveBeenCalledTimes(1)
    expect(defaultWiringMocks.runSnapshotCommit).toHaveBeenCalledTimes(1)
    expect(defaultWiringMocks.archiveStaleChapterDrafts).toHaveBeenCalledTimes(1)
    expect(defaultWiringMocks.reconcileArchivedDraftsInStatus).toHaveBeenCalledWith({
      projectPath: PROJECT,
      archivedDraftIds: ["draft_old_1"],
    })

    // 2) 回滚路径：触发默认 deleteChapterSnapshots 与 removeStagedSnapshot
    defaultWiringMocks.listStagedSnapshots.mockResolvedValueOnce([])
    defaultWiringMocks.runSnapshotCommit.mockRejectedValueOnce(new Error("COMMIT_FAIL"))
    const failRes1 = await runChapterCommitBundle(
      PROJECT,
      { chapterNumber: 12, draftId: draft.id, snapshot: { summary: "回滚测试" } },
      {
        readDraft: baseDeps.readDraft,
        resolveAdoptionTarget: baseDeps.resolveAdoptionTarget,
        loadCharacterStates: baseDeps.loadCharacterStates,
        loadForeshadowingTracker: baseDeps.loadForeshadowingTracker,
        loadSubplotBoard: baseDeps.loadSubplotBoard,
        loadStatus: baseDeps.loadStatus,
        loadEncounterMatrix: baseDeps.loadEncounterMatrix,
        loadResourceLedger: baseDeps.loadResourceLedger,
        loadSnapshot: vi.fn(async () => null),
        listSnapshotHistory: vi.fn(async () => []),
        readFileText: baseDeps.readFileText,
        writeFileText: baseDeps.writeFileText,
        deleteFile: baseDeps.deleteFile,
        listDirectory: baseDeps.listDirectory,
        assertLease: baseDeps.assertLease,
      },
    )
    expect(failRes1.ok).toBe(false)
    expect(defaultWiringMocks.deleteChapterSnapshots).toHaveBeenCalledWith(PROJECT, 12)
    expect(defaultWiringMocks.removeStagedSnapshot).toHaveBeenCalledWith(PROJECT, 12)

    // 3) 重提交回滚路径：触发默认 restoreSnapshotHistory
    defaultWiringMocks.listStagedSnapshots.mockResolvedValueOnce([])
    defaultWiringMocks.runSnapshotCommit.mockRejectedValueOnce(new Error("RECOMMIT_FAIL"))
    const histCalls = [
      [] as SnapshotHistoryEntry[],
      [{ fileName: "h1.json", path: "/h1.json", createdAt: "2026-12-28T00:00:00.000Z" }],
    ]
    let histIdx = 0
    const failRes2 = await runChapterCommitBundle(
      PROJECT,
      { chapterNumber: 12, draftId: draft.id, snapshot: { summary: "重提回滚" } },
      {
        readDraft: baseDeps.readDraft,
        resolveAdoptionTarget: baseDeps.resolveAdoptionTarget,
        loadCharacterStates: baseDeps.loadCharacterStates,
        loadForeshadowingTracker: baseDeps.loadForeshadowingTracker,
        loadSubplotBoard: baseDeps.loadSubplotBoard,
        loadStatus: baseDeps.loadStatus,
        loadEncounterMatrix: baseDeps.loadEncounterMatrix,
        loadResourceLedger: baseDeps.loadResourceLedger,
        loadSnapshot: vi.fn(async () => ({ chapterId: "ch-12", chapterNumber: 12, summary: "old" } as ChapterSnapshot)),
        listSnapshotHistory: vi.fn(async () => histCalls[histIdx++] ?? []),
        readFileText: baseDeps.readFileText,
        writeFileText: baseDeps.writeFileText,
        deleteFile: baseDeps.deleteFile,
        listDirectory: baseDeps.listDirectory,
        assertLease: baseDeps.assertLease,
      },
    )
    expect(failRes2.ok).toBe(false)
    expect(defaultWiringMocks.restoreSnapshotHistory).toHaveBeenCalledWith(PROJECT, 12, "h1.json")
  })
})

describe("batch-primitives-tools coverage: batch.prepare_volume_pack", () => {
  it("gracefully degrades when all 7 loaders reject and facts.json is non-array or corrupt", async () => {
    const rejectAll: Partial<BatchPrepareVolumePackDeps> = {
      loadOutlineModel: vi.fn(async () => { throw new Error("outline boom") }),
      loadSubplotBoard: vi.fn(async () => { throw new Error("subplot boom") }),
      loadForeshadowingTracker: vi.fn(async () => { throw new Error("fs boom") }),
      loadCharacterStates: vi.fn(async () => { throw new Error("char boom") }),
      loadEncounterMatrix: vi.fn(async () => { throw new Error("enc boom") }),
      loadResourceLedger: vi.fn(async () => { throw new Error("res boom") }),
      listChapters: vi.fn(async () => { throw new Error("ch boom") }),
      readFileText: vi.fn(async () => JSON.stringify({ notFacts: true })),
    }

    const res = await runBatchPrepareVolumePack(PROJECT, undefined, rejectAll)
    expect(res.ok).toBe(true)
    expect(res.currentChapter).toBe(1)
    expect(res.volumeNumber).toBe(1)
    expect(res.outlineContext.modelLoaded).toBe(false)
    expect(res.warnings).toHaveLength(7)
    expect(res.economicAndPowerBaseline.activeFactsSummary).toEqual({
      total: 0,
      active: 0,
      superseded: 0,
      expired: 0,
      sampleActiveFacts: [],
    })

    // facts.json 非法 JSON -> 追加 warning
    const badJsonRes = await runBatchPrepareVolumePack(
      PROJECT,
      { coldCastGapChapters: 0, maxItemsPerSection: 999 },
      { ...rejectAll, readFileText: vi.fn(async () => "{bad-json") },
    )
    expect(badJsonRes.warnings.some((w) => w.includes("facts.json 未就绪"))).toBe(true)
  })

  it("covers volume inference branches, sorting, partner capping, alive checks, and default listChapters wiring", async () => {
    const outlineModel: OutlineModel = {
      schemaVersion: 2,
      updatedAt: "",
      volumes: [
        {
          number: 1,
          title: "卷一",
          arc: "开篇",
          chapters: [],
        },
        {
          number: 2,
          title: "卷二",
          arc: "中盘",
          chapters: [
            { id: "c20", volume: 2, chapter: 20, title: "高潮", pov: "林墨", arc: "决战", entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: undefined as never, updatedAt: "" },
            { id: "c15", volume: 2, chapter: 15, title: "起势", pov: "林墨", arc: "铺垫", entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "探查", scenes: [], emotion: "" }, updatedAt: "" },
          ],
        },
        {
          number: 3,
          title: "卷三",
          arc: "终章",
          peakTier: "finale",
          peakIntensity: 99,
          peakClimaxEvent: "终局之战",
          chapters: [
            { id: "c30", volume: 3, chapter: 30, title: "大结局", pov: "林墨", arc: "收束", entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "收尾", scenes: [], emotion: "" }, updatedAt: "" },
          ],
        },
      ],
    }

    defaultWiringMocks.listScopeFiles.mockResolvedValueOnce([
      { name: "unnumbered.md", path: `${PROJECT}/chapters/第18章 暗涌.md` },
    ])

    const res = await runBatchPrepareVolumePack(
      PROJECT,
      { maxItemsPerSection: 20 },
      {
        loadOutlineModel: vi.fn(async () => ({ model: outlineModel })),
        loadSubplotBoard: vi.fn(async (): Promise<SubplotBoardStore> => ({
          items: [
            { id: "sp1", title: "非逾期晚见", status: "active", startChapter: 5, relatedCharacters: ["冷角B"], summary: "s1", progress: [], notes: "" },
            { id: "sp2", title: "逾期支线", status: "paused", startChapter: 2, lastSeenChapter: 4, targetResolutionChapter: 10, relatedCharacters: ["冷角A"], summary: "s2", progress: ["p1", "p2"], notes: "" },
            { id: "sp3", title: "已放弃", status: "active", startChapter: 1, abandoned: true, relatedCharacters: [], summary: "", progress: [], notes: "" },
          ],
          lastUpdated: "",
        })),
        loadForeshadowingTracker: vi.fn(async (): Promise<ForeshadowingStore> => ({
          items: [
            { id: "fs1", name: "推进伏笔", description: "d1", status: "advanced", plantedChapter: 10, advancedChapters: [14], relatedCharacters: ["冷角A"], relatedEvents: [], notes: "" },
            { id: "fs2", name: "早期伏笔", description: "d2", status: "planted", plantedChapter: 2, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
            { id: "fs3", name: "已放弃伏笔", description: "d3", status: "abandoned", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
          ],
          lastUpdated: "",
        })),
        loadCharacterStates: vi.fn(async (): Promise<CharacterStateStore> => ({
          characters: [
            // isAlive 省略且无 deathChapter -> 存活；有装备无 cultivation -> 进 powerStates
            { characterName: "冷角A", currentLocation: "山谷", status: "隐居", equipment: ["短刀"], abilities: [], relationships: {}, lastUpdatedChapter: 2, lastUpdatedAt: "" },
            // 存活，关联数低于冷角A，缺席章数相同
            { characterName: "冷角B", currentLocation: "古城", status: "潜伏", equipment: [], abilities: ["潜行"], relationships: {}, lastUpdatedChapter: 2, lastSeenChapter: 2, lastUpdatedAt: "", isAlive: true },
            // 存活，无关联但缺席最久
            { characterName: "冷角C", currentLocation: "荒原", status: "失踪", equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: 1, lastSeenChapter: 1, lastUpdatedAt: "", isAlive: true },
            // isAlive 省略但有 deathChapter -> 已故
            { characterName: "亡者甲", currentLocation: "墓地", status: "已故", equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: 3, lastUpdatedAt: "", deathChapter: 3 },
            // 活跃且含完整 cultivation + bottleneck
            { characterName: "主角", currentLocation: "宗门", status: "突破", equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: 18, lastSeenChapter: 18, lastUpdatedAt: "", isAlive: true, cultivation: { system: "玄门", realm: "金丹", stage: "后期", bottleneck: "心魔劫" } },
          ],
          lastUpdated: "",
        })),
        loadEncounterMatrix: vi.fn(async (): Promise<EncounterMatrixStore> => ({
          edges: [
            { a: "冷角A", b: "伙伴1", chapter: 1, context: "c", witnessedBy: [] },
            { a: "冷角A", b: "伙伴2", chapter: 1, context: "c", witnessedBy: [] },
            { a: "冷角A", b: "伙伴3", chapter: 1, context: "c", witnessedBy: [] },
            { a: "冷角A", b: "伙伴4", chapter: 1, context: "c", witnessedBy: [] },
            { a: "冷角A", b: "伙伴5", chapter: 1, context: "c", witnessedBy: [] },
            { a: "冷角A", b: "伙伴6", chapter: 1, context: "c", witnessedBy: [] },
            { a: "冷角A", b: "伙伴7", chapter: 1, context: "c", witnessedBy: [] },
          ],
          lastUpdated: "",
        })),
        loadResourceLedger: vi.fn(async (): Promise<ResourceLedgerStore> => ({
          entries: [
            { item: "神秘令牌", currentHolder: "主角", acquiredChapter: 5, transferHistory: [] },
          ],
          lastUpdated: "",
        })),
        readFileText: vi.fn(async () => JSON.stringify({
          facts: [
            { id: "f1", subject: "主角", predicate: "持有", object: "令牌", valid_at: 5, reference_time: 5, episodes: [5], source: "s" },
            { id: "f2", subject: "主角", predicate: "位于", object: "宗门", valid_at: 18, reference_time: 18, episodes: [18], source: "s" },
            { id: "f3", subject: "旧", predicate: "旧", object: "旧", valid_at: 2, expired_at: 10, reference_time: 2, episodes: [2], source: "s" },
          ],
        })),
      },
    )

    expect(defaultWiringMocks.listScopeFiles).toHaveBeenCalledWith(PROJECT, "chapters")
    expect(res.currentChapter).toBe(18)
    // 第18章未精确在大纲中，回退到 <= 18 最近章（第15章，卷2）
    expect(res.volumeNumber).toBe(2)
    expect(res.outlineContext.previousVolume?.chapterRange).toEqual({ start: null, end: null, count: 0 })
    expect(res.outlineContext.currentVolume?.chapters.map((c) => c.chapter)).toEqual([15, 20])
    expect(res.outlineContext.currentVolume?.chapters[1]?.goal).toBe("")
    expect(res.outlineContext.nextVolume?.peakClimaxEvent).toBe("终局之战")
    expect(res.unresolvedSubplots.map((s) => s.id)).toEqual(["sp2", "sp1"])
    expect(res.unresolvedSubplots[0]?.latestProgress).toBe("p2")
    expect(res.unresolvedSubplots[1]?.latestProgress).toBeNull()
    expect(res.openForeshadowing.map((f) => f.id)).toEqual(["fs2", "fs1"])
    expect(res.castSummary).toMatchObject({ total: 5, alive: 4, deceased: 1, coldCastCount: 3, activeRecentCount: 1 })
    expect(res.callbackCandidates[0]?.characterName).toBe("冷角A")
    expect(res.callbackCandidates[0]?.encounterPartners).toHaveLength(6)
    expect(res.economicAndPowerBaseline.resources[0]).toEqual({
      item: "神秘令牌",
      currentHolder: "主角",
      currentBalance: null,
      unit: null,
      lastAuditedChapter: null,
    })
    expect(res.economicAndPowerBaseline.powerStates.find((p) => p.characterName === "冷角A")?.realm).toBe("")
    expect(res.economicAndPowerBaseline.powerStates.find((p) => p.characterName === "主角")?.bottleneck).toBe("心魔劫")
    expect(res.economicAndPowerBaseline.activeFactsSummary.sampleActiveFacts.map((f) => f.id)).toEqual(["f2", "f1"])

    // 当所有大纲章号都大于 currentChapter 时回退到首卷号；explicit volumeNumber 优先
    const earlyRes = await runBatchPrepareVolumePack(
      PROJECT,
      { currentChapter: 1, maxItemsPerSection: 0 },
      {
        loadOutlineModel: vi.fn(async () => ({
          model: {
            schemaVersion: 2,
            updatedAt: "",
            volumes: [
              {
                number: 4,
                title: "卷四",
                arc: "后段",
                chapters: [
                  { id: "c50", volume: 4, chapter: 50, title: "五十", pov: "a", arc: "b", entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "", scenes: [], emotion: "" }, updatedAt: "" },
                ],
              },
            ],
          },
        })),
        loadSubplotBoard: vi.fn(async () => ({ items: [], lastUpdated: "" })),
        loadForeshadowingTracker: vi.fn(async () => ({ items: [], lastUpdated: "" })),
        loadCharacterStates: vi.fn(async () => ({ characters: [], lastUpdated: "" })),
        loadEncounterMatrix: vi.fn(async () => ({ edges: [], lastUpdated: "" })),
        loadResourceLedger: vi.fn(async () => ({ entries: [], lastUpdated: "" })),
        listChapters: vi.fn(async () => []),
        readFileText: vi.fn(async () => JSON.stringify({ facts: [] })),
      },
    )
    expect(earlyRes.volumeNumber).toBe(4)

    const explicitVol = await runBatchPrepareVolumePack(
      PROJECT,
      { volumeNumber: 3, currentChapter: 10 },
      {
        loadOutlineModel: vi.fn(async () => ({ model: null })),
        loadSubplotBoard: vi.fn(async () => ({ items: [], lastUpdated: "" })),
        loadForeshadowingTracker: vi.fn(async () => ({ items: [], lastUpdated: "" })),
        loadCharacterStates: vi.fn(async () => ({ characters: [], lastUpdated: "" })),
        loadEncounterMatrix: vi.fn(async () => ({ edges: [], lastUpdated: "" })),
        loadResourceLedger: vi.fn(async () => ({ entries: [], lastUpdated: "" })),
        listChapters: vi.fn(async () => []),
        readFileText: vi.fn(async () => JSON.stringify({ facts: [] })),
      },
    )
    expect(explicitVol.volumeNumber).toBe(3)

    // 覆盖稀疏字段与防御性回退（缺失数组/缺失 lastUpdatedChapter/重复 encounter 伙伴/仅 cultivation 无 abilities+equipment）
    const sparsePack = await runBatchPrepareVolumePack(
      PROJECT,
      { volumeNumber: 1 },
      {
        loadOutlineModel: vi.fn(async () => ({
          model: {
            schemaVersion: 2,
            updatedAt: "",
            volumes: [{ number: 1, title: "稀疏卷", arc: "a", chapters: undefined as unknown as [] }],
          },
        })),
        loadSubplotBoard: vi.fn(async () => ({
          items: [
            { id: "s_a", title: "甲支线", status: "active" as const, startChapter: 4, relatedCharacters: undefined as unknown as string[], summary: "", progress: undefined as unknown as string[], notes: "" },
            { id: "s_b", title: "乙支线", status: "active" as const, startChapter: 2, relatedCharacters: undefined as unknown as string[], summary: "", progress: [], notes: "" },
          ],
          lastUpdated: "",
        })),
        loadForeshadowingTracker: vi.fn(async () => ({
          items: [
            { id: "f_a", name: "稀疏伏笔", description: "", status: "planted" as const, plantedChapter: 1, advancedChapters: undefined as unknown as number[], relatedCharacters: undefined as unknown as string[], relatedEvents: [], notes: "" },
          ],
          lastUpdated: "",
        })),
        loadCharacterStates: vi.fn(async () => ({
          characters: [
            { characterName: "稀疏甲", currentLocation: "", status: "", equipment: undefined as unknown as string[], abilities: undefined as unknown as string[], relationships: {}, lastUpdatedChapter: undefined as unknown as number, lastUpdatedAt: "", isAlive: true, cultivation: { system: "仙", realm: "筑基" } },
            { characterName: "稀疏乙", currentLocation: "", status: "", equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: undefined as unknown as number, lastUpdatedAt: "", isAlive: true },
          ],
          lastUpdated: "",
        })),
        loadEncounterMatrix: vi.fn(async () => ({
          edges: [
            { a: "稀疏甲", b: "稀疏乙", chapter: 1, context: "c", witnessedBy: [] },
            { a: "稀疏丙", b: "稀疏乙", chapter: 1, context: "c", witnessedBy: [] },
          ],
          lastUpdated: "",
        })),
        loadResourceLedger: vi.fn(async () => ({ entries: undefined as unknown as [], lastUpdated: "" })),
        listChapters: vi.fn(async () => [{ name: "序言.md", path: `${PROJECT}/chapters/序言.md` }]),
        readFileText: vi.fn(async () => JSON.stringify({ facts: [] })),
      },
    )
    expect(sparsePack.ok).toBe(true)
    expect(sparsePack.currentChapter).toBe(1)
    expect(sparsePack.unresolvedSubplots.map((s) => s.id)).toEqual(["s_b", "s_a"])
    expect(sparsePack.economicAndPowerBaseline.powerStates[0]).toMatchObject({
      characterName: "稀疏甲",
      realm: "筑基",
      abilityCount: 0,
      equipmentCount: 0,
    })

    // 全部 store 字段为 undefined 时仍安全回退空数组
    const emptyStoresPack = await runBatchPrepareVolumePack(
      PROJECT,
      {},
      {
        loadOutlineModel: vi.fn(async () => ({ model: null })),
        loadSubplotBoard: vi.fn(async () => ({}) as unknown as SubplotBoardStore),
        loadForeshadowingTracker: vi.fn(async () => ({}) as unknown as ForeshadowingStore),
        loadCharacterStates: vi.fn(async () => ({}) as unknown as CharacterStateStore),
        loadEncounterMatrix: vi.fn(async () => ({}) as unknown as EncounterMatrixStore),
        loadResourceLedger: vi.fn(async () => ({}) as unknown as ResourceLedgerStore),
        listChapters: vi.fn(async () => []),
        readFileText: vi.fn(async () => JSON.stringify({ facts: [] })),
      },
    )
    expect(emptyStoresPack.castSummary.total).toBe(0)
    expect(emptyStoresPack.castSummary.encounterEdgeCount).toBe(0)
    expect(emptyStoresPack.economicAndPowerBaseline.resourceCount).toBe(0)
  })
})

describe("batch-primitives-tools coverage: review.compare_revisions", () => {
  it("validates revision input sides, draft fallbacks, safe file paths, and Windows drive normalization", async () => {
    const fallbackDraft = makeDraft({ id: "draft_from_list", chapterName: "", content: "列表回退正文" })
    const baseDeps: Partial<ReviewCompareRevisionsDeps> = {
      readDraft: vi.fn(async () => null),
      listDrafts: vi.fn(async () => [fallbackDraft]),
      readFileText: vi.fn(async () => "文件正文内容"),
      runMechanicalGate: vi.fn(async () => makeCompactGate()),
      runL9Diagnose: vi.fn(async () => ({ structuralDiagnosis: { flags: [] }, snapshot: { rawOverall: 8.8 } })),
    }

    // 缺失/非法类型/空字符串/空对象/非法 draftId/未找到草稿
    await expect(runReviewCompareRevisions(PROJECT, { draftA: 123, textB: "b" }, baseDeps)).rejects.toThrow("必须提供 draftA")
    await expect(runReviewCompareRevisions(PROJECT, { draftA: "   ", textB: "b" }, baseDeps)).rejects.toThrow("draftA 不能为空")
    await expect(runReviewCompareRevisions(PROJECT, { draftA: "draft_nonexistent", textB: "b" }, baseDeps)).rejects.toThrow("DRAFT_NOT_FOUND")
    await expect(runReviewCompareRevisions(PROJECT, { draftA: {}, textB: "b" }, baseDeps)).rejects.toThrow("draftId、text 或 filePath 之一")
    await expect(runReviewCompareRevisions(PROJECT, { draftA: { draftId: "bad id!" }, textB: "b" }, baseDeps)).rejects.toThrow("非法 draftId")
    await expect(runReviewCompareRevisions(PROJECT, { draftA: { draftId: "missing_id" }, textB: "b" }, baseDeps)).rejects.toThrow("DRAFT_NOT_FOUND")

    // 空项目根 / 控制字符 / 等于项目根路径本身
    await expect(runReviewCompareRevisions("   ", { draftA: { filePath: "chapters/ch1.md" }, textB: "b" }, baseDeps)).rejects.toThrow("项目根目录为空")
    await expect(runReviewCompareRevisions(PROJECT, { draftA: { filePath: "ch\x07.md" }, textB: "b" }, baseDeps)).rejects.toThrow("路径非法")
    await expect(runReviewCompareRevisions(PROJECT, { draftA: { filePath: PROJECT }, textB: "b" }, baseDeps)).rejects.toThrow("超出项目根目录边界")

    // 合法路径组合：字符串 draftId 走 listDrafts 回退 + 对象 draftId + 字符串相对文件 + 对象 ./ 相对文件 + Windows 盘符大小写
    const res1 = await runReviewCompareRevisions(
      PROJECT,
      {
        draftAId: "draft_from_list",
        filePathB: "./chapters/第5章.md",
        scoresA: { consistency: 9 },
        scoresB: { consistency: 9 },
      },
      baseDeps,
    )
    expect(res1.draftA.kind).toBe("draft")
    expect(res1.draftA.label).toBe("draft_from_list")
    expect(res1.draftB.kind).toBe("file")
    expect(res1.draftB.filePath).toBe(`${PROJECT}/chapters/第5章.md`)

    // Windows 盘符归一化 + 非 draft_ 前缀的纯 token 字符串回退为 inline + 对象 draftId/filePath 带 label
    const winRes = await runReviewCompareRevisions(
      "C:\\Books\\Demo\\",
      {
        draftA: "plainTokenNotDraft",
        draftB: { filePath: "c:/books/demo/chapters/第6章.md", label: "新版稿" },
        chapterNumber: 6,
      },
      baseDeps,
    )
    expect(winRes.draftA.kind).toBe("inline")
    expect(winRes.draftB.kind).toBe("file")
    expect(winRes.draftB.label).toBe("新版稿")

    const objDraftRes = await runReviewCompareRevisions(
      PROJECT,
      {
        draftA: { draftId: "draft_from_list", label: "自定义标签" },
        draftB: { text: "补充正文B", draftId: "custom_b_id" },
      },
      baseDeps,
    )
    expect(objDraftRes.draftA.label).toBe("自定义标签")
    expect(objDraftRes.draftB.draftId).toBe("custom_b_id")

    // 无 label 的对象 draftId（同时覆盖 chapterName 存在与为空回退 id）及 filePathA 别名
    const namedDraft = makeDraft({ id: "draft_named", chapterName: "第8章 试剑.md", content: "试剑正文" })
    const aliasRes = await runReviewCompareRevisions(
      PROJECT,
      {
        filePathA: "chapters/第7章.md",
        draftB: { draftId: "draft_named" },
      },
      {
        ...baseDeps,
        readDraft: vi.fn(async (_pp, id) => (id === "draft_named" ? namedDraft : null)),
      },
    )
    expect(aliasRes.draftA.kind).toBe("file")
    expect(aliasRes.draftB.label).toBe("第8章 试剑.md")

    const unnamedObjDraftRes = await runReviewCompareRevisions(
      PROJECT,
      {
        draftA: { draftId: "draft_from_list" },
        textB: "对照正文",
      },
      baseDeps,
    )
    expect(unnamedObjDraftRes.draftA.label).toBe("draft_from_list")

    await expect(
      runReviewCompareRevisions(PROJECT, { draftA: { text: "   \n  " }, textB: "b" }, baseDeps),
    ).rejects.toThrow("draftId、text 或 filePath 之一")
  })

  it("covers all 4 regression reasons, all 8 tie-breaking tiers, full gate metrics, empty text rhythm, and default wiring", async () => {
    const sharedIssue: MechanicalGateIssue = {
      priority: "P1",
      gate: "anti_ai",
      severity: "warning",
      type: "anti_ai",
      message: "共性残留问题",
      evidence: "ev",
      suggestion: "fix",
    }

    // 1) draftB 触发全部 4 条退化理由（P0 增、P1 增、verdict 降级、L9 下降 > 0.05）+ FullReport metrics.slop.penalty + 空白文本节奏
    const fullGateNoSummary = {
      ...makeCompactGate({ verdict: "warning", p0Errors: 0, p1Errors: 0, issues: [sharedIssue] }),
      detailLevel: "full" as const,
      metricsSummary: undefined,
      metrics: { slop: { penalty: 3.4 } },
    } as unknown as MechanicalGateReport

    const gateNoMetrics = {
      ...makeCompactGate({ verdict: "fail", p0Errors: 1, p1Errors: 1, issues: [sharedIssue] }),
      metricsSummary: undefined,
    } as unknown as MechanicalGateCompactReport

    const regRes = await runReviewCompareRevisions(
      PROJECT,
      {
        draftA: { filePath: "chapters/empty-v1.md", label: "v1" },
        draftB: { text: "第一段。\n\n第二段更长一些内容。", label: "v2" },
      },
      {
        readFileText: vi.fn(async () => "   \n\n  "),
        runMechanicalGate: vi.fn(async (input) =>
          input.text.trim() === "" ? fullGateNoSummary : gateNoMetrics,
        ),
        runL9Diagnose: vi.fn(async (_pp, p) =>
          String(p.text).trim() === ""
            ? {
                structuralDiagnosis: { flags: ["FLAG_A"] },
                snapshot: {
                  rawOverall: 9.0,
                  rawScores: { consistency: 9, continuity: 9, character: 9, thrill: 9, pacing: 9, pull: 9 },
                },
              }
            : {
                structuralDiagnosis: { flags: ["FLAG_B"] },
                snapshot: {
                  calibratedOverall: 8.2,
                  rawScores: { consistency: 8, continuity: 8, character: 8, thrill: 8, pacing: 8, pull: 8 },
                },
              },
        ),
      },
    )
    expect(regRes.winner).toBe("draftA")
    expect(regRes.regressionDetected).toBe(true)
    expect(regRes.regressionReasons).toHaveLength(4)
    expect(regRes.draftA.slopPenalty).toBe(3.4)
    expect(regRes.draftB.slopPenalty).toBe(0)
    expect(regRes.draftA.wordCount).toBe(0)
    expect(regRes.draftA.paraSd).toBe(0)
    expect(regRes.comparison.mechanicalDiff.persistedIssueCount).toBe(1)
    expect(regRes.comparison.l9Diff.introducedFlags).toEqual(["FLAG_B"])
    expect(regRes.comparison.l9Diff.dimensionDeltas).toEqual({
      consistency: -1,
      continuity: -1,
      character: -1,
      thrill: -1,
      pacing: -1,
      pull: -1,
    })

    // 2) draftA 胜出但无退化（例如仅 P0 warning 增加，summary 不含「检测到退化」）
    const legacyPassVerdict = "pass" as unknown as MechanicalGateCompactReport["verdict"]
    const noRegAWin = await runReviewCompareRevisions(
      PROJECT,
      { textA: "甲稿正文", textB: "乙稿正文" },
      {
        runMechanicalGate: vi.fn(async (input) =>
          input.text === "甲稿正文"
            ? makeCompactGate({ verdict: legacyPassVerdict, p0Warnings: 0 })
            : makeCompactGate({ verdict: legacyPassVerdict, p0Warnings: 2 }),
        ),
        runL9Diagnose: vi.fn(async () => ({ structuralDiagnosis: { flags: "invalid" }, snapshot: {} })),
      },
    )
    expect(noRegAWin.winner).toBe("draftA")
    expect(noRegAWin.regressionDetected).toBe(false)
    expect(noRegAWin.summary).not.toContain("检测到退化")
    expect(noRegAWin.draftA.l9Overall).toBeNull()
    expect(noRegAWin.comparison.l9Diff.overallDelta).toBeNull()

    // 3) 细粒度决胜层：L9 分差 < 0.05 忽略，走 l9Flags；flags 相同走 slopPenalty (>= 0.2)；slop 差 < 0.2 走 p1WarningCount
    const flagWin = await runReviewCompareRevisions(
      PROJECT,
      { textA: "甲稿A", textB: "乙稿B" },
      {
        runMechanicalGate: vi.fn(async () => makeCompactGate({ verdict: "mechanical_pass_pending_semantic", slopPenalty: 1.0 })),
        runL9Diagnose: vi.fn(async (_pp, p) =>
          p.text === "甲稿A"
            ? { structuralDiagnosis: { flags: ["F1"] }, snapshot: { calibratedOverall: 9.0 } }
            : { structuralDiagnosis: { flags: [] }, snapshot: { calibratedOverall: 9.02 } },
        ),
      },
    )
    expect(flagWin.winner).toBe("draftB")

    const slopWin = await runReviewCompareRevisions(
      PROJECT,
      { textA: "甲稿A", textB: "乙稿B" },
      {
        runMechanicalGate: vi.fn(async (input) =>
          makeCompactGate({ verdict: "mechanical_pass_pending_semantic", slopPenalty: input.text === "甲稿A" ? 2.5 : 2.0 }),
        ),
        runL9Diagnose: vi.fn(async () => ({ structuralDiagnosis: { flags: [] }, snapshot: { calibratedOverall: 9.0 } })),
      },
    )
    expect(slopWin.winner).toBe("draftB")

    const p1WarnWin = await runReviewCompareRevisions(
      PROJECT,
      { textA: "甲稿A", textB: "乙稿B" },
      {
        runMechanicalGate: vi.fn(async (input) =>
          makeCompactGate({
            verdict: "mechanical_pass_pending_semantic",
            slopPenalty: input.text === "甲稿A" ? 2.05 : 2.0,
            p1Warnings: input.text === "甲稿A" ? 3 : 1,
          }),
        ),
        runL9Diagnose: vi.fn(async () => ({ structuralDiagnosis: { flags: [] }, snapshot: { calibratedOverall: 9.0 } })),
      },
    )
    expect(p1WarnWin.winner).toBe("draftB")

    // 4) 默认 deps 连线（不传 runMechanicalGate / runL9Diagnose / listChapters）
    defaultWiringMocks.runMechanicalGateForMcp.mockResolvedValue(makeCompactGate({ verdict: "mechanical_pass_pending_semantic" }))
    defaultWiringMocks.runReviewL9Diagnose.mockImplementation(async (_pp, _p, l9Deps) => {
      await l9Deps?.listChapters?.(PROJECT)
      return { structuralDiagnosis: { flags: [] }, snapshot: { calibratedOverall: 9.0 } }
    })
    const defaultRes = await runReviewCompareRevisions(PROJECT, { textA: "默认A", textB: "默认B" })
    expect(defaultRes.winner).toBe("tie")
    expect(defaultWiringMocks.runMechanicalGateForMcp).toHaveBeenCalledTimes(2)
    expect(defaultWiringMocks.runReviewL9Diagnose).toHaveBeenCalledTimes(2)
    expect(defaultWiringMocks.listScopeFiles).toHaveBeenCalledWith(PROJECT, "chapters")
  })
})
