// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { SubplotBoardStore } from "@/lib/novel/canon"
import type { ArchiveStaleDraftsReport, ChapterSnapshot, SnapshotHistoryEntry } from "@/lib/novel/chapter"
import type { CharacterStateStore, EncounterMatrixStore } from "@/lib/novel/character"
import { assertLeaseWritable, type ChapterDraft, type NovelSessionStatus } from "@/lib/novel/control-plane"
import type { OutlineModel, StoryCompass } from "@/lib/novel/director"
import type { ForeshadowingStore, ResourceLedgerStore } from "@/lib/novel/memory"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import type { MechanicalGateCompactReport, MechanicalGateIssue } from "./mechanical-gate"
import type { StagedSnapshotSummary } from "./snapshot-staging-tool"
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
    content: "寒风卷过石阶，林墨收剑入鞘。\n\n远处传来钟声，宗门试炼正式收尾。",
    createdAt: 1700000012000,
    status: "draft",
    revisionRound: 2,
    adoptionGate: {
      status: "passed",
    },
    ...overrides,
  }
}

function makeCommitDeps(overrides: Partial<ChapterCommitBundleDeps> = {}): {
  deps: ChapterCommitBundleDeps
  state: {
    charStore: CharacterStateStore
    fsStore: ForeshadowingStore
    subStore: SubplotBoardStore
    compass: StoryCompass
    status: NovelSessionStatus
    encounterMatrix: EncounterMatrixStore
    resourceLedger: ResourceLedgerStore
    facts: Array<{ chapter: number; text: string }>
    committedSnapshots: Map<number, ChapterSnapshot>
    snapshotHistory: Map<number, SnapshotHistoryEntry[]>
    stagedSnapshots: Map<number, StagedSnapshotSummary>
    files: Map<string, string>
  }
  spies: {
    runDraftAccept: ReturnType<typeof vi.fn>
    runSnapshotStageCandidate: ReturnType<typeof vi.fn>
    runSnapshotCommit: ReturnType<typeof vi.fn>
    saveCharacterStates: ReturnType<typeof vi.fn>
    saveForeshadowingTracker: ReturnType<typeof vi.fn>
    saveSubplotBoard: ReturnType<typeof vi.fn>
    saveStoryCompass: ReturnType<typeof vi.fn>
    saveStatus: ReturnType<typeof vi.fn>
    saveEncounterMatrix: ReturnType<typeof vi.fn>
    saveResourceLedger: ReturnType<typeof vi.fn>
    deleteChapterSnapshots: ReturnType<typeof vi.fn>
    restoreSnapshotHistory: ReturnType<typeof vi.fn>
    removeStagedSnapshot: ReturnType<typeof vi.fn>
    archiveStaleDrafts: ReturnType<typeof vi.fn>
    reconcileArchivedDrafts: ReturnType<typeof vi.fn>
    writeFileText: ReturnType<typeof vi.fn>
    deleteFile: ReturnType<typeof vi.fn>
  }
} {
  const draft = makeDraft()
  const draftFilePath = `${PROJECT}/.qm-drafts/${draft.id}.md`
  const preAcceptDraftMarkdown = `---\ndraft_id: ${draft.id}\nchapter_name: "${draft.chapterName}"\nstatus: draft\n---\n\n${draft.content}`
  const postAcceptDraftMarkdown = `---\ndraft_id: ${draft.id}\nchapter_name: "${draft.chapterName}"\nstatus: saved\n---\n\n${draft.content}`

  const state: {
    charStore: CharacterStateStore
    fsStore: ForeshadowingStore
    subStore: SubplotBoardStore
    compass: StoryCompass
    status: NovelSessionStatus
    encounterMatrix: EncounterMatrixStore
    resourceLedger: ResourceLedgerStore
    facts: Array<{ chapter: number; text: string }>
    committedSnapshots: Map<number, ChapterSnapshot>
    snapshotHistory: Map<number, SnapshotHistoryEntry[]>
    stagedSnapshots: Map<number, StagedSnapshotSummary>
    files: Map<string, string>
  } = {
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
        },
      ],
      lastUpdated: "2026-12-27T00:00:00.000Z",
    },
    fsStore: {
      items: [
        {
          id: "fs_jade_seal",
          name: "古玉印记",
          description: "林墨掌心微光",
          status: "planted" as const,
          plantedChapter: 3,
          advancedChapters: [7],
          relatedCharacters: ["林墨"],
          relatedEvents: [],
          notes: "",
        },
      ],
      lastUpdated: "2026-12-27T00:00:00.000Z",
    },
    subStore: {
      items: [
        {
          id: "sp_sect_trial",
          title: "外门大比暗流",
          status: "active" as const,
          startChapter: 8,
          lastSeenChapter: 11,
          targetResolutionChapter: 15,
          relatedCharacters: ["林墨", "苏清"],
          summary: "长老暗中改动抽签顺序",
          progress: ["Ch11: 发现签筒暗格"],
          notes: "",
        },
      ],
      lastUpdated: "2026-12-27T00:00:00.000Z",
    },
    compass: {
      endingDirection: "破除宗门黑幕并远行中州",
      openThreads: ["外门大比暗流"],
      estimatedScale: "预计 4-6 卷",
      finalVolumeDeclared: false,
      lastUpdated: "2026-12-27T00:00:00.000Z",
    },
    status: {
      schema_version: "1",
      session_id: "sess_ch12",
      source: "deep_chapter_generation",
      status: "running",
      created_at: "2026-12-27T00:00:00.000Z",
      updated_at: "2026-12-27T00:00:00.000Z",
      draft: {
        draft_id: draft.id,
        file_path: `.qm-drafts/${draft.id}.md`,
        draft_status: "ready",
        updated_at: "2026-12-27T00:00:00.000Z",
      },
    } as unknown as NovelSessionStatus,
    encounterMatrix: {
      edges: [{ a: "林墨", b: "苏清", chapter: 11, context: "广场汇合", witnessedBy: [] }],
      lastUpdated: "2026-12-27T00:00:00.000Z",
    },
    resourceLedger: {
      entries: [{ item: "下品灵石", currentHolder: "林墨", acquiredChapter: 1, transferHistory: [], currentBalance: 100, unit: "枚", lastAuditedChapter: 11 }],
      lastUpdated: "2026-12-27T00:00:00.000Z",
    },
    facts: [{ chapter: 11, text: "林墨位于外门广场" }],
    committedSnapshots: new Map<number, ChapterSnapshot>(),
    snapshotHistory: new Map<number, SnapshotHistoryEntry[]>(),
    stagedSnapshots: new Map<number, StagedSnapshotSummary>(),
    files: new Map<string, string>([[draftFilePath, preAcceptDraftMarkdown]]),
  }

  const spies = {
    runDraftAccept: vi.fn(async () => {
      state.files.set(draftFilePath, postAcceptDraftMarkdown)
      state.status = {
        ...state.status,
        status: "completed",
        updated_at: "2026-12-28T12:00:00.000Z",
        draft: { ...(state.status.draft as Record<string, unknown>), draft_status: "saved" },
      } as unknown as NovelSessionStatus
      state.files.set(`${PROJECT}/chapters/第12章 破阵.md`, draft.content)
      return { acceptedCount: 1, failedCount: 0 }
    }),
    runSnapshotStageCandidate: vi.fn(async (_pp: string, params: Record<string, unknown>) => {
      const ch = Number(params.chapterNumber)
      const rawSnapshotJson = JSON.stringify(params.snapshot ?? {})
      state.stagedSnapshots.set(ch, {
        chapterNumber: ch,
        path: `${PROJECT}/.novel/staging/snapshots/ch-${ch}.json`,
        stagedAt: "2026-12-28T12:00:00.000Z",
        sha256: "staged-sha",
        ...(typeof params.sourceDraftId === "string" ? { sourceDraftId: params.sourceDraftId } : {}),
        summaryPreview: "staged",
        rawSnapshotJson,
      })
      return { staged: true, chapterNumber: ch }
    }),
    runSnapshotCommit: vi.fn(async (_pp: string, params: Record<string, unknown>) => {
      const ch = Number(params.chapterNumber)
      state.stagedSnapshots.delete(ch)
      if (state.committedSnapshots.has(ch)) {
        const prevHist = state.snapshotHistory.get(ch) ?? []
        state.snapshotHistory.set(ch, [
          { fileName: `2026-12-28T12-00-00.000Z.snapshot.json`, path: `${PROJECT}/.novel/snapshots/history/012/2026-12-28T12-00-00.000Z.snapshot.json`, createdAt: "2026-12-28T12:00:00.000Z" },
          ...prevHist,
        ])
      }
      state.committedSnapshots.set(ch, { chapterId: `chapter-${ch}`, chapterNumber: ch, summary: "已提交快照" } as ChapterSnapshot)
      state.facts.push({ chapter: ch, text: `第${ch}章新增事实` })
      state.encounterMatrix.edges.push({ a: "林墨", b: "长老", chapter: ch, context: "破阵对峙", witnessedBy: [] })
      state.resourceLedger.entries[0]!.currentBalance = 220
      return { committedCount: 1, failedCount: 0, formalMemoryMutated: true }
    }),
    saveCharacterStates: vi.fn(async (_pp: string, next: CharacterStateStore) => {
      state.charStore = JSON.parse(JSON.stringify(next)) as CharacterStateStore
    }),
    saveForeshadowingTracker: vi.fn(async (_pp: string, next: ForeshadowingStore) => {
      state.fsStore = JSON.parse(JSON.stringify(next)) as ForeshadowingStore
    }),
    saveSubplotBoard: vi.fn(async (_pp: string, next: SubplotBoardStore) => {
      state.subStore = JSON.parse(JSON.stringify(next)) as SubplotBoardStore
    }),
    saveStoryCompass: vi.fn(async (_pp: string, next: StoryCompass) => {
      state.compass = JSON.parse(JSON.stringify(next)) as StoryCompass
    }),
    saveStatus: vi.fn(async (_pp: string, next: NovelSessionStatus) => {
      state.status = JSON.parse(JSON.stringify(next)) as NovelSessionStatus
    }),
    saveEncounterMatrix: vi.fn(async (_pp: string, next: EncounterMatrixStore) => {
      state.encounterMatrix = JSON.parse(JSON.stringify(next)) as EncounterMatrixStore
    }),
    saveResourceLedger: vi.fn(async (_pp: string, next: ResourceLedgerStore) => {
      state.resourceLedger = JSON.parse(JSON.stringify(next)) as ResourceLedgerStore
    }),
    deleteChapterSnapshots: vi.fn(async (_pp: string, ch: number) => {
      state.committedSnapshots.delete(ch)
      state.facts = state.facts.filter((f) => f.chapter !== ch)
    }),
    restoreSnapshotHistory: vi.fn(async (_pp: string, ch: number, _fileName: string) => {
      state.committedSnapshots.set(ch, { chapterId: `chapter-${ch}`, chapterNumber: ch, summary: "历史恢复快照" } as ChapterSnapshot)
    }),
    removeStagedSnapshot: vi.fn(async (_pp: string, ch: number) => {
      state.stagedSnapshots.delete(ch)
    }),
    archiveStaleDrafts: vi.fn(async (): Promise<ArchiveStaleDraftsReport> => ({
      archivedIds: ["draft_ch12_v1"],
      keptIds: [draft.id],
      protectedReadyIds: [],
      skippedIds: [],
      auditRecords: [],
    })),
    reconcileArchivedDrafts: vi.fn(async () => {}),
    writeFileText: vi.fn(async (p: string, c: string) => {
      state.files.set(p, c)
    }),
    deleteFile: vi.fn(async (p: string) => {
      state.files.delete(p)
    }),
  }

  const deps: ChapterCommitBundleDeps = {
    listDrafts: vi.fn(async () => [draft]),
    readDraft: vi.fn(async (_pp, id) => (id === draft.id ? draft : null)),
    resolveAdoptionTarget: vi.fn(async () => `${PROJECT}/chapters/第12章 破阵.md`),
    listStagedSnapshots: vi.fn(async () => [...state.stagedSnapshots.values()]),
    runDraftAccept: spies.runDraftAccept,
    runSnapshotStageCandidate: spies.runSnapshotStageCandidate,
    runSnapshotCommit: spies.runSnapshotCommit,
    loadCharacterStates: vi.fn(async () => JSON.parse(JSON.stringify(state.charStore)) as CharacterStateStore),
    saveCharacterStates: spies.saveCharacterStates,
    loadForeshadowingTracker: vi.fn(async () => JSON.parse(JSON.stringify(state.fsStore)) as ForeshadowingStore),
    saveForeshadowingTracker: spies.saveForeshadowingTracker,
    loadSubplotBoard: vi.fn(async () => JSON.parse(JSON.stringify(state.subStore)) as SubplotBoardStore),
    saveSubplotBoard: spies.saveSubplotBoard,
    loadStoryCompass: vi.fn(async () => JSON.parse(JSON.stringify(state.compass)) as StoryCompass),
    saveStoryCompass: spies.saveStoryCompass,
    loadStatus: vi.fn(async () => JSON.parse(JSON.stringify(state.status)) as NovelSessionStatus),
    saveStatus: spies.saveStatus,
    loadEncounterMatrix: vi.fn(async () => JSON.parse(JSON.stringify(state.encounterMatrix)) as EncounterMatrixStore),
    saveEncounterMatrix: spies.saveEncounterMatrix,
    loadResourceLedger: vi.fn(async () => JSON.parse(JSON.stringify(state.resourceLedger)) as ResourceLedgerStore),
    saveResourceLedger: spies.saveResourceLedger,
    loadSnapshot: vi.fn(async (_pp, ch) => state.committedSnapshots.get(ch) ?? null),
    listSnapshotHistory: vi.fn(async (_pp, ch) => [...(state.snapshotHistory.get(ch) ?? [])]),
    deleteChapterSnapshots: spies.deleteChapterSnapshots,
    restoreSnapshotHistory: spies.restoreSnapshotHistory,
    removeStagedSnapshot: spies.removeStagedSnapshot,
    archiveStaleDrafts: spies.archiveStaleDrafts,
    reconcileArchivedDrafts: spies.reconcileArchivedDrafts,
    readFileText: vi.fn(async (p: string) => {
      if (!state.files.has(p)) throw new Error(`ENOENT: ${p}`)
      return state.files.get(p)!
    }),
    writeFileText: spies.writeFileText,
    deleteFile: spies.deleteFile,
    withLock: vi.fn(async (_pp, fn) => fn()),
    now: () => "2026-12-28T12:00:00.000Z",
    ...overrides,
  }
  return { deps, state, spies }
}

function makeMechanicalReport(opts: {
  verdict: MechanicalGateCompactReport["verdict"]
  blockingGate?: MechanicalGateCompactReport["blockingGate"]
  p0Errors?: number
  p0Warnings?: number
  p1Errors?: number
  p1Warnings?: number
  slopPenalty?: number
  issues?: MechanicalGateIssue[]
  paraSd?: number
}): MechanicalGateCompactReport {
  return {
    detailLevel: "compact",
    mechanicalOnly: true,
    semanticReviewCompleted: false,
    verdict: opts.verdict,
    blockingGate: opts.blockingGate ?? null,
    chapterNumber: 12,
    genre: "xianxia",
    bodySha256: "abc",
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
          paragraphCount: 3,
          totalNonWhitespaceChars: 90,
          meanParaChars: 30,
          paraSd: opts.paraSd,
          minParaChars: 20,
          maxNonDialogueParaChars: 40,
          consecutiveShortRuns: [],
          h11Violations: [],
          findings: [],
        }
      : undefined,
    bodyStats: {
      rawChars: 100,
      bodyChars: 100,
      nonWhitespaceChars: 90,
      lineCount: 3,
      lengthSpec: { targetChars: 3000, minChars: 1800, draftMaxChars: 5500, maxOutputTokens: 8192 },
      lengthStatus: "ok",
    },
    summary: {
      verdict: opts.verdict,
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

describe("runChapterCommitBundle (chapter.commit_bundle)", () => {
  it("dryRun validates SHA256 and plans mutations with ZERO disk writes", async () => {
    const { deps, spies } = makeCommitDeps()
    const sha = await computeCheckpointDigest(makeDraft().content)
    const res = await runChapterCommitBundle(
      PROJECT,
      {
        chapterNumber: 12,
        draftId: "draft_ch12_v2",
        expectedSha256: sha,
        dryRun: true,
        snapshot: { summary: "林墨破阵胜出", particleUpdates: [{ key: "灵石", delta: 50 }] },
        characterStateUpdates: [{ characterName: "林墨", currentLocation: "藏经阁" }],
        foreshadowingUpdates: [{ id: "fs_jade_seal", status: "advanced", advancedChapters: [7, 12] }],
        subplotUpdates: [{ id: "sp_sect_trial", progressEntry: "Ch12: 当众揭穿签筒" }],
        compassUpdate: { newThreads: ["内门长老追查"] },
      },
      deps,
    )

    expect(res.ok).toBe(true)
    expect(res.dryRun).toBe(true)
    expect(res.stepsPlanned).toEqual([
      "draft.accept",
      "snapshot.stage_candidate",
      "snapshot.commit",
      "ledger.character_states",
      "ledger.foreshadowing",
      "ledger.subplots",
      "ledger.story_compass",
    ])
    expect(res.committedSteps).toEqual([])
    expect(spies.runDraftAccept).not.toHaveBeenCalled()
    expect(spies.runSnapshotStageCandidate).not.toHaveBeenCalled()
    expect(spies.runSnapshotCommit).not.toHaveBeenCalled()
    expect(spies.saveCharacterStates).not.toHaveBeenCalled()
    expect(spies.saveForeshadowingTracker).not.toHaveBeenCalled()
    expect(spies.saveSubplotBoard).not.toHaveBeenCalled()
    expect(spies.saveStoryCompass).not.toHaveBeenCalled()
    expect(spies.writeFileText).not.toHaveBeenCalled()
    expect(spies.deleteFile).not.toHaveBeenCalled()
  })

  it("rejects invalid preflight inputs (chapterNumber, SHA256 mismatch, unready draft, bad snapshot)", async () => {
    const { deps } = makeCommitDeps()
    await expect(runChapterCommitBundle(PROJECT, { chapterNumber: 0 }, deps)).rejects.toThrow("正整数")
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, draftId: "draft_ch12_v2", expectedSha256: "deadbeef" }, deps),
    ).rejects.toThrow("SHA256_MISMATCH")
    await expect(
      runChapterCommitBundle(PROJECT, { chapterNumber: 12, draftId: "draft_ch12_v2", snapshot: {} }, deps),
    ).rejects.toThrow("INVALID_SNAPSHOT")

    const unreadyDraft = makeDraft({ adoptionGate: undefined })
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, draftId: unreadyDraft.id },
        { ...deps, readDraft: vi.fn(async () => unreadyDraft) },
      ),
    ).rejects.toThrow("DRAFT_NOT_READY")
  })

  it("commits draft + snapshot (preserving particleUpdates & knowledgeChanges) + all ledgers atomically", async () => {
    const { deps, state, spies } = makeCommitDeps()
    const snapshotPayload = {
      summary: "林墨破阵晋级",
      particleUpdates: [{ entity: "林墨", resource: "下品灵石", delta: 120 }],
      knowledgeChanges: [{ character: "林墨", learns: "长老私藏灵脉图" }],
    }
    const res = await runChapterCommitBundle(
      PROJECT,
      {
        chapterNumber: 12,
        draftId: "draft_ch12_v2",
        archiveStaleDrafts: true,
        snapshot: snapshotPayload,
        characterStateUpdates: [{ characterName: "林墨", currentLocation: "藏经阁", status: "完好" }],
        foreshadowingUpdates: [{ id: "fs_jade_seal", status: "resolved", resolvedChapter: 12 }],
        subplotUpdates: [{ id: "sp_sect_trial", status: "resolved", resolvedChapter: 12, progressEntry: "Ch12: 试炼真相大白" }],
        compassUpdate: { resolvedThreads: ["外门大比暗流"], newThreads: ["中州灵脉线索"] },
      },
      deps,
    )

    expect(res.ok).toBe(true)
    expect(res.rolledBack).toBe(false)
    expect(res.updatedLedgers).toEqual(["character-states", "foreshadowing-tracker", "subplot-board", "story-compass"])
    expect(spies.runDraftAccept).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({ draftId: "draft_ch12_v2", archiveStaleDrafts: false, commitStagedSnapshot: false }),
    )
    expect(spies.archiveStaleDrafts).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({
        keepLatestPerChapter: 1,
        archiveUnreviewedForFormalChapters: true,
        actor: "mcp:chapter.commit_bundle",
      }),
    )
    expect(spies.reconcileArchivedDrafts).toHaveBeenCalledWith(PROJECT, ["draft_ch12_v1"])
    expect(spies.saveStoryCompass.mock.invocationCallOrder[0]!).toBeLessThan(
      spies.archiveStaleDrafts.mock.invocationCallOrder[0]!,
    )
    expect(res.committedSteps).toContain("draft.archive_stale")
    expect(spies.runSnapshotCommit).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({
        chapterNumber: 12,
        snapshot: expect.objectContaining({
          chapterNumber: 12,
          particleUpdates: snapshotPayload.particleUpdates,
          knowledgeChanges: snapshotPayload.knowledgeChanges,
        }),
      }),
    )
    expect(state.charStore.characters[0]?.currentLocation).toBe("藏经阁")
    expect(state.fsStore.items[0]?.status).toBe("resolved")
    expect(state.subStore.items[0]?.progress).toContain("Ch12: 试炼真相大白")
    expect(state.compass.openThreads).toEqual(["中州灵脉线索"])
  })

  it("rolls back ledgers and removes newly created formal chapter on mid-bundle failure", async () => {
    const { deps, state, spies } = makeCommitDeps()
    spies.saveSubplotBoard.mockImplementationOnce(async () => {
      throw new Error("DISK_FULL_SUBPLOT")
    })

    const res = await runChapterCommitBundle(
      PROJECT,
      {
        chapterNumber: 12,
        draftId: "draft_ch12_v2",
        snapshot: { summary: "破阵成功" },
        characterStateUpdates: [{ characterName: "林墨", currentLocation: "藏经阁" }],
        foreshadowingUpdates: [{ id: "fs_jade_seal", status: "resolved", resolvedChapter: 12 }],
        subplotUpdates: [{ id: "sp_sect_trial", status: "resolved" }],
      },
      deps,
    )

    expect(res.ok).toBe(false)
    expect(res.rolledBack).toBe(true)
    expect(res.error).toContain("DISK_FULL_SUBPLOT")
    expect(res.updatedLedgers).toEqual([])
    expect(state.charStore.characters[0]?.currentLocation).toBe("外门广场")
    expect(state.fsStore.items[0]?.status).toBe("planted")
    expect(state.files.has(`${PROJECT}/chapters/第12章 破阵.md`)).toBe(false)
    expect(spies.deleteFile).toHaveBeenCalledWith(`${PROJECT}/chapters/第12章 破阵.md`)
  })

  it("restores pre-existing formal chapter content on rollback", async () => {
    const { deps, state, spies } = makeCommitDeps()
    const formalPath = `${PROJECT}/chapters/第12章 破阵.md`
    state.files.set(formalPath, "旧版第12章正式正文")
    spies.runSnapshotCommit.mockRejectedValueOnce(new Error("CANON_WRITE_FAILED"))

    const res = await runChapterCommitBundle(
      PROJECT,
      {
        chapterNumber: 12,
        draftId: "draft_ch12_v2",
        snapshot: { summary: "破阵" },
      },
      deps,
    )

    expect(res.ok).toBe(false)
    expect(res.rolledBack).toBe(true)
    expect(state.files.get(formalPath)).toBe("旧版第12章正式正文")
    expect(spies.writeFileText).toHaveBeenCalledWith(formalPath, "旧版第12章正式正文")
  })

  it("commits from existing staged snapshot without re-staging and reports partial rollback errors", async () => {
    const { deps, spies } = makeCommitDeps({
      listStagedSnapshots: vi.fn(async () => [
        { chapterNumber: 12, path: `${PROJECT}/.novel/staging/snapshots/ch-12.json`, stagedAt: "2026-12-28T00:00:00.000Z", sha256: "abc", summaryPreview: "staged", rawSnapshotJson: '{"summary":"staged"}' },
      ]),
    })
    const res = await runChapterCommitBundle(PROJECT, { chapterNumber: 12 }, deps)
    expect(res.ok).toBe(true)
    expect(res.committedSteps).toEqual(["draft.accept", "snapshot.commit"])
    expect(spies.runSnapshotStageCandidate).not.toHaveBeenCalled()

    const { deps: failDeps, spies: failSpies } = makeCommitDeps()
    failSpies.runSnapshotCommit.mockRejectedValueOnce(new Error("SNAPSHOT_ERR"))
    failSpies.deleteFile.mockRejectedValueOnce(new Error("UNLINK_EACCES"))
    const failed = await runChapterCommitBundle(PROJECT, { chapterNumber: 12, snapshot: { summary: "s" } }, failDeps)
    expect(failed.ok).toBe(false)
    expect(failed.rolledBack).toBe(false)
    expect(failed.rollbackErrors?.[0]).toContain("UNLINK_EACCES")
  })

  it("Issue #107: dry-validates invalid ledger patches BEFORE runDraftAccept with zero disk writes", async () => {
    const { deps, state, spies } = makeCommitDeps()
    const draftPath = `${PROJECT}/.qm-drafts/draft_ch12_v2.md`
    const originalDraftRaw = state.files.get(draftPath)

    // New foreshadowing entry missing name (both without id and with unknown id)
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, foreshadowingUpdates: [{ status: "planted", description: "缺少名称" }] },
        deps,
      ),
    ).rejects.toThrow("缺少 name")
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, foreshadowingUpdates: [{ id: "fs_unknown_999", status: "resolved" }] },
        deps,
      ),
    ).rejects.toThrow("缺少 name")

    // New subplot entry missing title (both without id and with unknown id)
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, subplotUpdates: [{ status: "active", summary: "缺少标题" }] },
        deps,
      ),
    ).rejects.toThrow("缺少 title")
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, subplotUpdates: [{ id: "sp_unknown_999", status: "resolved" }] },
        deps,
      ),
    ).rejects.toThrow("缺少 title")

    // Invalid compass patch
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, compassUpdate: { declareFinalVolume: 0 } },
        deps,
      ),
    ).rejects.toThrow("正整数")

    expect(spies.runDraftAccept).not.toHaveBeenCalled()
    expect(spies.runSnapshotCommit).not.toHaveBeenCalled()
    expect(spies.writeFileText).not.toHaveBeenCalled()
    expect(spies.deleteFile).not.toHaveBeenCalled()
    expect(spies.archiveStaleDrafts).not.toHaveBeenCalled()
    expect(state.files.get(draftPath)).toBe(originalDraftRaw)
  })

  it("Issue #107: handles runDraftAccept pre-write throw cleanly without spurious deleteFile error and tolerates ENOENT on rollback", async () => {
    const { deps, state, spies } = makeCommitDeps()
    const draftPath = `${PROJECT}/.qm-drafts/draft_ch12_v2.md`
    const originalDraftRaw = state.files.get(draftPath)!

    // Pre-write failure inside runDraftAccept when formal chapter did not exist
    spies.runDraftAccept.mockRejectedValueOnce(new Error("ACCEPT_LOCK_TIMEOUT"))
    spies.deleteFile.mockRejectedValueOnce(new Error("ENOENT: no such file"))

    const res = await runChapterCommitBundle(
      PROJECT,
      { chapterNumber: 12, draftId: "draft_ch12_v2", archiveStaleDrafts: true },
      deps,
    )

    expect(res.ok).toBe(false)
    expect(res.rolledBack).toBe(true)
    expect(res.rollbackErrors).toBeUndefined()
    expect(res.error).toContain("ACCEPT_LOCK_TIMEOUT")
    expect(spies.deleteFile).not.toHaveBeenCalled()
    expect(spies.archiveStaleDrafts).not.toHaveBeenCalled()
    expect(state.files.get(draftPath)).toBe(originalDraftRaw)

    // Post-accept failure where formal chapter is already absent -> ENOENT ignored cleanly
    const { deps: enoentDeps, spies: enoentSpies } = makeCommitDeps()
    enoentSpies.runSnapshotCommit.mockRejectedValueOnce(new Error("SNAP_BOOM"))
    enoentSpies.deleteFile.mockRejectedValueOnce(new Error("ENOENT: already gone"))
    const res2 = await runChapterCommitBundle(
      PROJECT,
      { chapterNumber: 12, snapshot: { summary: "破阵" } },
      enoentDeps,
    )
    expect(res2.ok).toBe(false)
    expect(res2.rolledBack).toBe(true)
    expect(res2.rollbackErrors).toBeUndefined()
  })

  it("Issue #107: full rollback restores draft file, staged snapshot, facts, encounter-matrix, resource-ledger, status, and skips stale draft archival", async () => {
    const { deps, state, spies } = makeCommitDeps()
    const draftPath = `${PROJECT}/.qm-drafts/draft_ch12_v2.md`
    const preAcceptDraftRaw = state.files.get(draftPath)!
    const preStaged: StagedSnapshotSummary = {
      chapterNumber: 12,
      path: `${PROJECT}/.novel/staging/snapshots/ch-12.json`,
      stagedAt: "2026-12-28T11:00:00.000Z",
      sha256: "pre-staged-sha",
      sourceDraftId: "draft_ch12_v2",
      summaryPreview: "破阵暂存快照",
      rawSnapshotJson: JSON.stringify({ summary: "破阵暂存快照", events: ["破阵"] }),
    }
    state.stagedSnapshots.set(12, preStaged)

    // Fail AFTER draft.accept + snapshot.commit + characterStates + foreshadowing
    spies.saveSubplotBoard.mockImplementationOnce(async () => {
      throw new Error("POST_SNAPSHOT_LEDGER_FAIL")
    })

    const res = await runChapterCommitBundle(
      PROJECT,
      {
        chapterNumber: 12,
        draftId: "draft_ch12_v2",
        archiveStaleDrafts: true,
        characterStateUpdates: [{ characterName: "林墨", currentLocation: "藏经阁" }],
        foreshadowingUpdates: [{ id: "fs_jade_seal", status: "resolved", resolvedChapter: 12 }],
        subplotUpdates: [{ id: "sp_sect_trial", status: "resolved" }],
      },
      deps,
    )

    expect(res.ok).toBe(false)
    expect(res.rolledBack).toBe(true)
    expect(res.rollbackErrors).toBeUndefined()
    expect(res.error).toContain("POST_SNAPSHOT_LEDGER_FAIL")
    // 1. Draft file restored to pre-accept status: draft (never stuck in saved)
    expect(state.files.get(draftPath)).toBe(preAcceptDraftRaw)
    expect(state.files.get(draftPath)).toContain("status: draft")
    // 2. Formal chapter removed
    expect(state.files.has(`${PROJECT}/chapters/第12章 破阵.md`)).toBe(false)
    // 3. Staged snapshot restored so retry can find it
    expect(state.stagedSnapshots.has(12)).toBe(true)
    expect(spies.runSnapshotStageCandidate).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({
        chapterNumber: 12,
        sourceDraftId: "draft_ch12_v2",
        snapshot: { summary: "破阵暂存快照", events: ["破阵"] },
      }),
    )
    // 4. Snapshot + facts rolled back via deleteChapterSnapshots
    expect(spies.deleteChapterSnapshots).toHaveBeenCalledWith(PROJECT, 12)
    expect(state.committedSnapshots.has(12)).toBe(false)
    expect(state.facts).toEqual([{ chapter: 11, text: "林墨位于外门广场" }])
    // 5. Encounter-matrix, resource-ledger, status, and ledgers restored
    expect(state.encounterMatrix.edges).toHaveLength(1)
    expect(state.resourceLedger.entries[0]?.currentBalance).toBe(100)
    expect(state.status.status).toBe("running")
    expect(state.status.updated_at).toBe("2026-12-27T00:00:00.000Z")
    expect((state.status.draft as { draft_status?: string }).draft_status).toBe("ready")
    expect(state.charStore.characters[0]?.currentLocation).toBe("外门广场")
    expect(state.fsStore.items[0]?.status).toBe("planted")
    // 6. Stale drafts NOT archived
    expect(spies.archiveStaleDrafts).not.toHaveBeenCalled()
    expect(spies.reconcileArchivedDrafts).not.toHaveBeenCalled()
  })

  it("Issue #107: restores previous chapter snapshot history on rollback when re-committing an existing chapter", async () => {
    const { deps, state, spies } = makeCommitDeps()
    state.committedSnapshots.set(12, { chapterId: "chapter-12", chapterNumber: 12, summary: "旧版第12章快照" } as ChapterSnapshot)
    spies.saveStoryCompass.mockRejectedValueOnce(new Error("COMPASS_WRITE_ERR"))

    const res = await runChapterCommitBundle(
      PROJECT,
      {
        chapterNumber: 12,
        draftId: "draft_ch12_v2",
        snapshot: { summary: "重提第12章快照" },
        compassUpdate: { newThreads: ["新长线"] },
      },
      deps,
    )

    expect(res.ok).toBe(false)
    expect(res.rolledBack).toBe(true)
    expect(spies.deleteChapterSnapshots).not.toHaveBeenCalled()
    expect(spies.restoreSnapshotHistory).toHaveBeenCalledWith(PROJECT, 12, "2026-12-28T12-00-00.000Z.snapshot.json")
    expect(spies.removeStagedSnapshot).toHaveBeenCalledWith(PROJECT, 12)
  })

  it("Issue #107 review: rolls back partial formal chapter write inside throwing runDraftAccept and reads staged snapshots inside lock", async () => {
    // 1. runDraftAccept writes formal chapter then throws on internal post-write step
    const { deps, state, spies } = makeCommitDeps()
    const formalPath = `${PROJECT}/chapters/第12章 破阵.md`
    spies.runDraftAccept.mockImplementationOnce(async () => {
      state.files.set(formalPath, "# 第12章 破阵\n\n已写出的半成品正式稿")
      throw new Error("INTERNAL_LIVING_DOCS_WRITE_ERR")
    })
    const partialRes = await runChapterCommitBundle(PROJECT, { chapterNumber: 12, draftId: "draft_ch12_v2" }, deps)
    expect(partialRes.ok).toBe(false)
    expect(partialRes.rolledBack).toBe(true)
    expect(spies.deleteFile).toHaveBeenCalledWith(formalPath)
    expect(state.files.has(formalPath)).toBe(false)

    // 2. Existing formal chapter overwritten inside throwing runDraftAccept is restored
    const { deps: ovDeps, state: ovState, spies: ovSpies } = makeCommitDeps()
    ovState.files.set(formalPath, "# 第12章 破阵\n\n原始正式稿")
    ovSpies.runDraftAccept.mockImplementationOnce(async () => {
      ovState.files.set(formalPath, "# 第12章 破阵\n\n损坏覆盖稿")
      throw new Error("INTERNAL_STATUS_WRITE_ERR")
    })
    const ovRes = await runChapterCommitBundle(PROJECT, { chapterNumber: 12, draftId: "draft_ch12_v2" }, ovDeps)
    expect(ovRes.ok).toBe(false)
    expect(ovRes.rolledBack).toBe(true)
    expect(ovState.files.get(formalPath)).toBe("# 第12章 破阵\n\n原始正式稿")

    // 3. listStagedSnapshots runs INSIDE withLock (no TOCTOU window)
    const { deps: lockDeps, state: lockState } = makeCommitDeps()
    const events: string[] = []
    lockDeps.withLock = vi.fn(async (_pp, fn) => {
      events.push("lock:enter")
      lockState.stagedSnapshots.set(12, {
        chapterNumber: 12,
        path: `${PROJECT}/.novel/staging/snapshots/ch-12.json`,
        stagedAt: "2026-12-28T12:00:00.000Z",
        sha256: "locked-staged",
        summaryPreview: "锁内新出现暂存快照",
        rawSnapshotJson: JSON.stringify({ summary: "锁内新出现暂存快照" }),
      })
      try {
        return await fn()
      } finally {
        events.push("lock:exit")
      }
    })
    lockDeps.listStagedSnapshots = vi.fn(async () => {
      events.push("listStaged")
      return [...lockState.stagedSnapshots.values()]
    })
    const lockedRes = await runChapterCommitBundle(PROJECT, { chapterNumber: 12, draftId: "draft_ch12_v2" }, lockDeps)
    expect(lockedRes.ok).toBe(true)
    expect(lockedRes.committedSteps).toContain("snapshot.commit")
    expect(events.slice(0, 2)).toEqual(["lock:enter", "listStaged"])
  })

  it("Issue #193.1: forwards leaseHolder & leaseEtag to runDraftAccept and runSnapshotCommit without self LEASE_CONFLICT under active write lease", async () => {
    const activeLeaseStore = JSON.stringify({
      schemaVersion: 1,
      updatedAt: Date.now(),
      leases: {
        "chapter:12": {
          resource: "chapter:12",
          holder: "writer-sub-1",
          etag: "lease-ch12-r1",
          acquiredAt: Date.now() - 1000,
          renewedAt: Date.now() - 1000,
          expiresAt: Date.now() + 60_000,
          revision: 1,
        },
      },
    })
    const { deps, state, spies } = makeCommitDeps()
    state.files.set(`${PROJECT}/.novel/leases.json`, activeLeaseStore)

    // Wire runDraftAccept & runSnapshotCommit to enforce real assertLeaseWritable against state.files
    const origAccept = spies.runDraftAccept.getMockImplementation() as (
      pp: string,
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>
    spies.runDraftAccept.mockImplementation(async (pp: string, params: Record<string, unknown>) => {
      const leaseCheck = await assertLeaseWritable(pp, {
        resource: "chapter:12",
        holder: typeof params.leaseHolder === "string" ? params.leaseHolder : undefined,
        etag: typeof params.leaseEtag === "string" ? params.leaseEtag : undefined,
        readFileText: deps.readFileText,
      })
      if (!leaseCheck.ok) {
        throw new Error(`LEASE_CONFLICT: self-conflict in runDraftAccept (${leaseCheck.resource})`)
      }
      return origAccept(pp, params)
    })

    const origSnap = spies.runSnapshotCommit.getMockImplementation() as (
      pp: string,
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>
    spies.runSnapshotCommit.mockImplementation(async (pp: string, params: Record<string, unknown>) => {
      for (const resource of ["canon", "chapter:12"]) {
        const leaseCheck = await assertLeaseWritable(pp, {
          resource,
          holder: typeof params.leaseHolder === "string" ? params.leaseHolder : undefined,
          etag: typeof params.leaseEtag === "string" ? params.leaseEtag : undefined,
          readFileText: deps.readFileText,
        })
        if (!leaseCheck.ok) {
          throw new Error(`LEASE_CONFLICT: self-conflict in runSnapshotCommit (${leaseCheck.resource})`)
        }
      }
      return origSnap(pp, params)
    })

    // 1) Missing or foreign lease holder must fail with LEASE_CONFLICT before mutating anything
    await expect(
      runChapterCommitBundle(
        PROJECT,
        { chapterNumber: 12, draftId: "draft_ch12_v2", snapshot: { summary: "破阵成功" } },
        deps,
      ),
    ).rejects.toThrow("LEASE_CONFLICT")
    await expect(
      runChapterCommitBundle(
        PROJECT,
        {
          chapterNumber: 12,
          draftId: "draft_ch12_v2",
          snapshot: { summary: "破阵成功" },
          leaseHolder: "foreign-agent",
          leaseEtag: "lease-ch12-r1",
        },
        deps,
      ),
    ).rejects.toThrow("LEASE_CONFLICT")
    expect(spies.runDraftAccept).not.toHaveBeenCalled()
    expect(spies.runSnapshotCommit).not.toHaveBeenCalled()

    // 2) Active lease holder passing leaseHolder + leaseEtag succeeds cleanly end-to-end
    const okRes = await runChapterCommitBundle(
      PROJECT,
      {
        chapterNumber: 12,
        draftId: "draft_ch12_v2",
        snapshot: { summary: "林墨破阵胜出" },
        leaseHolder: "writer-sub-1",
        leaseEtag: "lease-ch12-r1",
      },
      deps,
    )
    expect(okRes.ok).toBe(true)
    expect(okRes.committedSteps).toEqual(["draft.accept", "snapshot.stage_candidate", "snapshot.commit"])
    expect(spies.runDraftAccept).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({
        draftId: "draft_ch12_v2",
        leaseHolder: "writer-sub-1",
        leaseEtag: "lease-ch12-r1",
      }),
    )
    expect(spies.runSnapshotCommit).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({
        chapterNumber: 12,
        leaseHolder: "writer-sub-1",
        leaseEtag: "lease-ch12-r1",
      }),
    )
  })
})

describe("runBatchPrepareVolumePack (batch.prepare_volume_pack)", () => {
  it("aggregates outline, unresolved subplots, open foreshadowing, cold-cast callbacks, and baseline read-only", async () => {
    const outlineModel: OutlineModel = {
      schemaVersion: 2,
      updatedAt: "",
      volumes: [
        {
          number: 1,
          title: "第一卷 潜龙在渊",
          arc: "外门蛰伏与大比破局",
          peakTier: "rising",
          peakIntensity: 85,
          peakClimaxEvent: "外门大比揭露暗箱",
          chapters: [
            { id: "v01c012", volume: 1, chapter: 12, title: "破阵", pov: "林墨", arc: "大比", entities: ["林墨"], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "赢下关键战", scenes: [], emotion: "" }, updatedAt: "" },
          ],
        },
        {
          number: 2,
          title: "第二卷 问道中州",
          arc: "离开宗门踏入中州",
          peakTier: "climax",
          peakIntensity: 92,
          chapters: [
            { id: "v02c013", volume: 2, chapter: 13, title: "辞别山门", pov: "林墨", arc: "启程", entities: ["林墨"], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "告别师友", scenes: [], emotion: "" }, updatedAt: "" },
          ],
        },
      ],
    }

    const factsJson = JSON.stringify({
      schema_version: "facts/1.0",
      facts: [
        { id: "fact-1", subject: "林墨", predicate: "境界", object: "筑基初期", valid_at: 12, reference_time: 12, episodes: [12], source: "snapshot" },
        { id: "fact-2", subject: "林墨", predicate: "境界", object: "炼气九层", valid_at: 5, invalid_at: 12, supersededBy: "fact-1", reference_time: 5, episodes: [5], source: "snapshot" },
      ],
      episodes: [{ chapter: 12, fact_ids: ["fact-1"] }],
      next_id: 3,
    })

    const deps: Partial<BatchPrepareVolumePackDeps> = {
      loadOutlineModel: vi.fn(async () => ({ model: outlineModel })),
      loadSubplotBoard: vi.fn(async (): Promise<SubplotBoardStore> => ({
        items: [
          { id: "sp1", title: "掌门旧伤", status: "active", startChapter: 2, lastSeenChapter: 4, targetResolutionChapter: 10, relatedCharacters: ["周老"], summary: "旧毒未清", progress: ["Ch4: 药方残缺"], notes: "" },
          { id: "sp2", title: "已收束支线", status: "resolved", startChapter: 1, resolvedChapter: 6, relatedCharacters: [], summary: "完结", progress: [], notes: "" },
        ],
        lastUpdated: "",
      })),
      loadForeshadowingTracker: vi.fn(async (): Promise<ForeshadowingStore> => ({
        items: [
          { id: "fs1", name: "断剑残纹", description: "指向古宗门", status: "planted", plantedChapter: 2, advancedChapters: [], relatedCharacters: ["周老"], relatedEvents: [], notes: "" },
          { id: "fs2", name: "已回收", description: "", status: "resolved", plantedChapter: 1, resolvedChapter: 5, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
        ],
        lastUpdated: "",
      })),
      loadCharacterStates: vi.fn(async () => ({
        characters: [
          { characterName: "林墨", currentLocation: "藏经阁", status: "完好", equipment: ["青霜剑"], abilities: ["流云步"], relationships: {}, lastUpdatedChapter: 12, lastSeenChapter: 12, lastUpdatedAt: "", isAlive: true, cultivation: { system: "灵脉修仙", realm: "筑基", stage: "初期" } },
          { characterName: "周老", currentLocation: "药庐", status: "隐居", equipment: [], abilities: ["炼丹"], relationships: {}, lastUpdatedChapter: 3, lastSeenChapter: 3, lastUpdatedAt: "", isAlive: true },
          { characterName: "反派甲", currentLocation: "荒山", status: "身亡", equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: 2, lastSeenChapter: 2, lastUpdatedAt: "", isAlive: false, deathChapter: 2 },
        ],
        lastUpdated: "",
      })),
      loadEncounterMatrix: vi.fn(async (): Promise<EncounterMatrixStore> => ({
        edges: [{ a: "林墨", b: "周老", chapter: 3, context: "药庐问药", witnessedBy: [] }],
        lastUpdated: "",
      })),
      loadResourceLedger: vi.fn(async (): Promise<ResourceLedgerStore> => ({
        entries: [{ item: "下品灵石", currentHolder: "林墨", acquiredChapter: 1, transferHistory: [], currentBalance: 480, unit: "枚", lastAuditedChapter: 12 }],
        lastUpdated: "",
      })),
      listChapters: vi.fn(async () => [{ name: "第12章 破阵.md", path: `${PROJECT}/chapters/第12章 破阵.md` }]),
      readFileText: vi.fn(async () => factsJson),
    }

    const res = await runBatchPrepareVolumePack(PROJECT, { coldCastGapChapters: 6 }, deps)

    expect(res.ok).toBe(true)
    expect(res.currentChapter).toBe(12)
    expect(res.volumeNumber).toBe(1)
    expect(res.outlineContext.currentVolume?.title).toBe("第一卷 潜龙在渊")
    expect(res.outlineContext.nextVolume?.title).toBe("第二卷 问道中州")
    expect(res.unresolvedSubplots).toHaveLength(1)
    expect(res.unresolvedSubplots[0]?.overdue).toBe(true)
    expect(res.openForeshadowing).toHaveLength(1)
    expect(res.openForeshadowing[0]?.chaptersOpen).toBe(10)
    expect(res.castSummary).toMatchObject({ total: 3, alive: 2, deceased: 1, coldCastCount: 1, encounterEdgeCount: 1 })
    expect(res.callbackCandidates).toHaveLength(1)
    expect(res.callbackCandidates[0]).toMatchObject({
      characterName: "周老",
      chaptersAbsent: 9,
      linkedOpenForeshadowings: ["断剑残纹"],
      linkedOpenSubplots: ["掌门旧伤"],
      encounterPartners: ["林墨"],
    })
    expect(res.economicAndPowerBaseline.resources[0]).toMatchObject({ item: "下品灵石", currentBalance: 480 })
    expect(res.economicAndPowerBaseline.powerStates[0]).toMatchObject({ characterName: "林墨", realm: "筑基", stage: "初期" })
    expect(res.economicAndPowerBaseline.activeFactsSummary).toMatchObject({ total: 2, active: 1, superseded: 1, expired: 0 })
    expect(res.meta.diskWrites).toBe(0)
  })

  it("Issue #114: accepts chapterNumber alias and computes true activeRecentCount/coldCastCount before slicing callbackCandidates", async () => {
    const deps: Partial<BatchPrepareVolumePackDeps> = {
      loadOutlineModel: vi.fn(async () => ({ model: { schemaVersion: 2, updatedAt: "", volumes: [] } })),
      loadSubplotBoard: vi.fn(async () => ({ items: [], lastUpdated: "" })),
      loadForeshadowingTracker: vi.fn(async () => ({ items: [], lastUpdated: "" })),
      loadCharacterStates: vi.fn(async () => ({
        characters: [
          { characterName: "活跃甲", currentLocation: "城内", status: "正常", equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: 20, lastSeenChapter: 20, lastUpdatedAt: "", isAlive: true },
          { characterName: "冷角1", currentLocation: "北境", status: "正常", equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: 1, lastSeenChapter: 1, lastUpdatedAt: "", isAlive: true },
          { characterName: "冷角2", currentLocation: "南疆", status: "正常", equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: 2, lastSeenChapter: 2, lastUpdatedAt: "", isAlive: true },
          { characterName: "冷角3", currentLocation: "西域", status: "正常", equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: 3, lastSeenChapter: 3, lastUpdatedAt: "", isAlive: true },
          { characterName: "冷角4", currentLocation: "东海", status: "正常", equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: 4, lastSeenChapter: 4, lastUpdatedAt: "", isAlive: true },
        ],
        lastUpdated: "",
      })),
      loadEncounterMatrix: vi.fn(async () => ({ edges: [], lastUpdated: "" })),
      loadResourceLedger: vi.fn(async () => ({ entries: [], lastUpdated: "" })),
      listChapters: vi.fn(async () => []),
      readFileText: vi.fn(async () => {
        throw new Error("ENOENT")
      }),
    }

    const res = await runBatchPrepareVolumePack(
      PROJECT,
      { chapterNumber: 20, coldCastGapChapters: 5, maxItemsPerSection: 2 },
      deps,
    )
    expect(res.currentChapter).toBe(20)
    expect(res.callbackCandidates).toHaveLength(2)
    expect(res.castSummary).toMatchObject({
      total: 5,
      alive: 5,
      deceased: 0,
      coldCastCount: 4,
      activeRecentCount: 1,
    })
  })
})

describe("runReviewCompareRevisions (review.compare_revisions)", () => {
  it("selects draftB when P0/P1 issues are fixed and L9 score improves", async () => {
    const draftA = makeDraft({ id: "draft_a", content: "第一段简短内容。\n\n第二段依然很短。" })
    const draftB = makeDraft({ id: "draft_b", content: "第一段重写后细节充沛，人物动作连贯自然。\n\n第二段节奏拉开，情绪起伏层次分明。\n\n第三段以冷静留白收束本章。" })
    const p1Issue: MechanicalGateIssue = {
      priority: "P1",
      gate: "anti_ai",
      severity: "error",
      type: "anti_ai",
      message: "机械 slop 阻断",
      evidence: "penalty 8.2",
      suggestion: "降 AI 味",
    }

    const deps: Partial<ReviewCompareRevisionsDeps> = {
      readDraft: vi.fn(async (_pp, id) => (id === "draft_a" ? draftA : id === "draft_b" ? draftB : null)),
      listDrafts: vi.fn(async () => [draftA, draftB]),
      runMechanicalGate: vi.fn(async (input) =>
        input.text === draftA.content
          ? makeMechanicalReport({ verdict: "fail", blockingGate: "anti_ai", p1Errors: 1, slopPenalty: 8.2, issues: [p1Issue], paraSd: 4.5 })
          : makeMechanicalReport({ verdict: "mechanical_pass_pending_semantic", slopPenalty: 1.5, issues: [], paraSd: 18.2 }),
      ),
      runL9Diagnose: vi.fn(async (_pp, p) =>
        p.text === draftA.content
          ? { structuralDiagnosis: { flags: ["CHORUS_SING"], instructions: [] }, snapshot: { rawOverall: 8.2, calibratedOverall: 8.2, rawScores: { consistency: 9.0, thrill: 7.8 } } }
          : { structuralDiagnosis: { flags: [], instructions: [] }, snapshot: { rawOverall: 9.2, calibratedOverall: 9.2, rawScores: { consistency: 9.2, thrill: 9.1 } } },
      ),
    }

    const res = await runReviewCompareRevisions(PROJECT, { draftA: "draft_a", draftB: "draft_b" }, deps)

    expect(res.ok).toBe(true)
    expect(res.winner).toBe("draftB")
    expect(res.regressionDetected).toBe(false)
    expect(res.comparison.mechanicalDiff.fixedIssues).toHaveLength(1)
    expect(res.comparison.mechanicalDiff.introducedIssues).toHaveLength(0)
    expect(res.comparison.l9Diff.fixedFlags).toEqual(["CHORUS_SING"])
    expect(res.comparison.l9Diff.overallDelta).toBe(1)
    expect(res.comparison.rhythmDiff.wordCountDelta).toBeGreaterThan(0)
    expect(res.meta.diskWrites).toBe(0)
  })

  it("enforces P0 > P1 > P2 priority and flags regression when draftB introduces a P0 error despite higher P2 score", async () => {
    const p0Issue: MechanicalGateIssue = {
      priority: "P0",
      gate: "consistency",
      severity: "error",
      type: "consistency_mechanical",
      message: "已故角色复活出场",
      evidence: "反派甲",
      suggestion: "删除出场",
    }
    const deps: Partial<ReviewCompareRevisionsDeps> = {
      runMechanicalGate: vi.fn(async (input) =>
        input.text === "基线正文"
          ? makeMechanicalReport({ verdict: "mechanical_pass_pending_semantic", slopPenalty: 2.0, issues: [] })
          : makeMechanicalReport({ verdict: "fail", blockingGate: "consistency", p0Errors: 1, slopPenalty: 1.0, issues: [p0Issue] }),
      ),
      runL9Diagnose: vi.fn(async (_pp, p) =>
        p.text === "基线正文"
          ? { structuralDiagnosis: { flags: [], instructions: [] }, snapshot: { rawOverall: 8.5, calibratedOverall: 8.5, rawScores: { consistency: 9.0 } } }
          : { structuralDiagnosis: { flags: [], instructions: [] }, snapshot: { rawOverall: 9.5, calibratedOverall: 9.5, rawScores: { consistency: 6.0 } } },
      ),
    }

    const res = await runReviewCompareRevisions(
      PROJECT,
      { draftA: { text: "基线正文", label: "v1" }, draftB: { text: "修订正文", label: "v2" } },
      deps,
    )

    expect(res.winner).toBe("draftA")
    expect(res.regressionDetected).toBe(true)
    expect(res.regressionReasons.some((r) => r.includes("P0"))).toBe(true)
    expect(res.comparison.mechanicalDiff.introducedIssues).toHaveLength(1)
  })

  it("returns tie for identical metrics and rejects path traversal", async () => {
    const deps: Partial<ReviewCompareRevisionsDeps> = {
      runMechanicalGate: vi.fn(async () => makeMechanicalReport({ verdict: "mechanical_pass_pending_semantic", slopPenalty: 1.0 })),
      runL9Diagnose: vi.fn(async () => ({ structuralDiagnosis: { flags: [], instructions: [] }, snapshot: { rawOverall: 9.0, calibratedOverall: 9.0, rawScores: {} } })),
    }
    const tie = await runReviewCompareRevisions(PROJECT, { textA: "一段文字", textB: "一段文字" }, deps)
    expect(tie.winner).toBe("tie")
    expect(tie.regressionDetected).toBe(false)

    await expect(
      runReviewCompareRevisions(PROJECT, { draftA: { filePath: "../secret.md" }, textB: "ok" }, deps),
    ).rejects.toThrow("路径非法")

    // Issue #114: strict assertSafeFilePath rejects outside absolute paths, sibling prefix tricks, and UNC/drive-relative paths
    for (const badPath of [
      "/etc/passwd",
      "C:/Windows/win.ini",
      `${PROJECT}-evil/chapter-1.md`,
      "//server/share/secret.md",
      "C:relative-drive.md",
    ]) {
      await expect(
        runReviewCompareRevisions(PROJECT, { draftA: { filePath: badPath }, textB: "ok" }, deps),
      ).rejects.toThrow(/越出项目目录|路径非法/)
    }

    // Valid absolute path strictly inside PROJECT is allowed
    const readFileText = vi.fn(async () => "合法项目内正文")
    const insideRes = await runReviewCompareRevisions(
      PROJECT,
      { draftA: { filePath: `${PROJECT}/QM/chapters/ch-1.md` }, textB: "合法项目内正文" },
      { ...deps, readFileText },
    )
    expect(insideRes.winner).toBe("tie")
    expect(readFileText).toHaveBeenCalledWith(`${PROJECT}/QM/chapters/ch-1.md`)
  })

  it("#161.4: overwrite re-commit rollback restores 4 domain containers, timeline.json, facts.json, projection-status.json, and wiki entity/memory files", async () => {
    const { captureCommitBundleBackups, rollbackCommitBundle } = await import("./batch-primitives-rollback")
    const files = new Map<string, string>([
      [`${PROJECT}/.qm-drafts/draft_12.md`, "draft-v1"],
      [`${PROJECT}/chapters/ch-12.md`, "formal-v1"],
      [`${PROJECT}/.novel/characters-store.json`, '{"version":1,"domain":"characters","cognitionState":{"v":1}}'],
      [`${PROJECT}/.novel/plot-store.json`, '{"version":1,"domain":"plot","foreshadowing":{"items":[]}}'],
      [`${PROJECT}/.novel/ledgers-store.json`, '{"version":1,"domain":"ledgers","emotionalArcs":{"beats":[]}}'],
      [`${PROJECT}/.novel/summaries-store.json`, '{"version":1,"domain":"summaries","chapterSummaries":{"chapters":[]}}'],
      [`${PROJECT}/.novel/timeline.json`, '{"version":1,"entries":[{"chapterNumber":1,"event":"旧事件"}],"serial":1,"updatedAt":""}'],
      [`${PROJECT}/.novel/facts.json`, '{"facts":[{"id":"fact-1","subject":"林渊","predicate":"位置","object":"青云宗","valid_at":1,"source":"s","episodes":[1]}],"episodes":[{"chapter":1,"fact_ids":["fact-1"]}],"next_id":2}'],
      [`${PROJECT}/.novel/projection-status.json`, '{"schemaVersion":"2","projections":{},"chapters":{}}'],
      [`${PROJECT}/wiki/entities/林渊.md`, "# 林渊旧卡"],
      [`${PROJECT}/wiki/memory/timeline.md`, "# 旧时间线"],
    ])
    const deps = {
      readFileText: async (p: string) => {
        const hit = files.get(p)
        if (hit === undefined) throw new Error(`ENOENT: ${p}`)
        return hit
      },
      writeFileText: async (p: string, c: string) => { files.set(p, c) },
      deleteFile: async (p: string) => { files.delete(p) },
      listDirectory: async (dir: string) =>
        [...files.keys()]
          .filter((k) => k.startsWith(`${dir}/`))
          .map((k) => ({ name: k.slice(dir.length + 1), path: k, is_dir: false })),
      loadSnapshot: async () => ({ chapterNumber: 12 } as never),
      listSnapshotHistory: async () => [],
      loadCharacterStates: async () => ({ characters: [], lastUpdated: "" }),
      saveCharacterStates: async () => {},
      loadForeshadowingTracker: async () => ({ items: [], lastUpdated: "" }),
      saveForeshadowingTracker: async () => {},
      loadSubplotBoard: async () => ({ items: [], lastUpdated: "" }),
      saveSubplotBoard: async () => {},
      loadStoryCompass: async () => ({ endingDirection: "", openThreads: [], estimatedScale: "", finalVolumeDeclared: false, lastUpdated: "" }),
      saveStoryCompass: async () => {},
    } as never

    const backups = await captureCommitBundleBackups(
      PROJECT,
      12,
      "draft_12",
      `${PROJECT}/chapters/ch-12.md`,
      null,
      { needSnap: true, needChar: false, needFs: false, needSub: false, needCompass: false },
      deps,
    )
    expect(backups.hadCommittedSnapshot).toBe(true)

    // 模拟覆写重提交后各真源被污染且新增了 wiki 实体文件
    files.set(`${PROJECT}/.novel/facts.json`, '{"facts":[{"id":"fact-dirty"}],"episodes":[],"next_id":3}')
    files.set(`${PROJECT}/.novel/characters-store.json`, '{"dirty":true}')
    files.set(`${PROJECT}/.novel/timeline.json`, '{"dirty":true}')
    files.set(`${PROJECT}/.novel/projection-status.json`, '{"dirty":true}')
    files.set(`${PROJECT}/wiki/entities/林渊.md`, "# 林渊脏卡")
    files.set(`${PROJECT}/wiki/entities/新角色.md`, "# 应被清理")
    files.set(`${PROJECT}/wiki/memory/timeline.md`, "# 脏时间线")

    const errors = await rollbackCommitBundle(
      PROJECT,
      12,
      backups,
      {
        draft: false, status: false, formal: false, stagedSnapshot: false, inlineStaged: false,
        snapshot: true, char: false, fs: false, sub: false, compass: false,
      },
      deps,
    )
    expect(errors).toEqual([])
    expect(files.get(`${PROJECT}/.novel/facts.json`)).toContain('"fact-1"')
    expect(files.get(`${PROJECT}/.novel/characters-store.json`)).toContain('"cognitionState"')
    expect(files.get(`${PROJECT}/.novel/timeline.json`)).toContain("旧事件")
    expect(files.get(`${PROJECT}/.novel/projection-status.json`)).toContain('"schemaVersion":"2"')
    expect(files.get(`${PROJECT}/wiki/entities/林渊.md`)).toBe("# 林渊旧卡")
    expect(files.has(`${PROJECT}/wiki/entities/新角色.md`)).toBe(false)
    expect(files.get(`${PROJECT}/wiki/memory/timeline.md`)).toBe("# 旧时间线")
  })

  it("Issue #207-4: commit_bundle 失败回滚同时还原 wiki/overview.md、index.md、log.md 并删除事务前不存在的新建 status.json", async () => {
    const { captureCommitBundleBackups, rollbackCommitBundle } = await import("./batch-primitives-rollback")
    const files = new Map<string, string>([
      [`${PROJECT}/wiki/overview.md`, "# 原概览\n最新定稿章节：第 11 章《旧末章》"],
      [`${PROJECT}/wiki/index.md`, "# 原索引"],
    ])
    const deps = {
      readFileText: async (p: string) => {
        const v = files.get(p)
        if (v === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        return v
      },
      writeFileText: async (p: string, c: string) => { files.set(p, c) },
      deleteFile: async (p: string) => { files.delete(p) },
      listDirectory: async () => [],
      loadStatus: async () => null,
      saveStatus: async () => {},
      loadCharacterStates: async () => ({ characters: [], lastUpdated: "" }),
      saveCharacterStates: async () => {},
      loadForeshadowingTracker: async () => ({ items: [], lastUpdated: "" }),
      saveForeshadowingTracker: async () => {},
      loadSubplotBoard: async () => ({ items: [], lastUpdated: "" }),
      saveSubplotBoard: async () => {},
      loadStoryCompass: async () => ({ endingDirection: "", openThreads: [], estimatedScale: "", finalVolumeDeclared: false, lastUpdated: "" }),
      saveStoryCompass: async () => {},
    } as never

    const backups = await captureCommitBundleBackups(
      PROJECT,
      12,
      "draft_12",
      `${PROJECT}/chapters/ch-12.md`,
      null,
      { needSnap: false, needChar: false, needFs: false, needSub: false, needCompass: false },
      deps,
    )
    expect(backups.statusExisted).toBe(false)

    // 模拟 draft.accept 写入了新建的 status.json 与 living docs 后，后续步骤失败触发回滚
    files.set(`${PROJECT}/.novel/status.json`, '{"status":"completed"}')
    files.set(`${PROJECT}/wiki/overview.md`, "# 脏概览\n最新定稿章节：第 12 章《失败章》")
    files.set(`${PROJECT}/wiki/index.md`, "# 脏索引")
    files.set(`${PROJECT}/wiki/log.md`, "# 新建脏日志")

    const errors = await rollbackCommitBundle(
      PROJECT,
      12,
      backups,
      {
        draft: true, status: true, formal: true, stagedSnapshot: false, inlineStaged: false,
        snapshot: false, char: false, fs: false, sub: false, compass: false,
      },
      deps,
    )
    expect(errors).toEqual([])
    expect(files.has(`${PROJECT}/.novel/status.json`)).toBe(false)
    expect(files.get(`${PROJECT}/wiki/overview.md`)).toBe("# 原概览\n最新定稿章节：第 11 章《旧末章》")
    expect(files.get(`${PROJECT}/wiki/index.md`)).toBe("# 原索引")
    expect(files.has(`${PROJECT}/wiki/log.md`)).toBe(false)
  })
})
