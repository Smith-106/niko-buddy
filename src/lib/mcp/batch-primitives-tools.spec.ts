// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { SubplotBoardStore } from "@/lib/novel/canon"
import type { CharacterStateStore, EncounterMatrixStore } from "@/lib/novel/character"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { OutlineModel, StoryCompass } from "@/lib/novel/director"
import type { ForeshadowingStore, ResourceLedgerStore } from "@/lib/novel/memory"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import type { MechanicalGateCompactReport, MechanicalGateIssue } from "./mechanical-gate"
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
    writeFileText: ReturnType<typeof vi.fn>
    deleteFile: ReturnType<typeof vi.fn>
  }
} {
  const state: {
    charStore: CharacterStateStore
    fsStore: ForeshadowingStore
    subStore: SubplotBoardStore
    compass: StoryCompass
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
    files: new Map<string, string>(),
  }

  const draft = makeDraft()
  const spies = {
    runDraftAccept: vi.fn(async () => {
      state.files.set(`${PROJECT}/chapters/第12章 破阵.md`, draft.content)
      return { acceptedCount: 1, failedCount: 0 }
    }),
    runSnapshotStageCandidate: vi.fn(async () => ({ staged: true, chapterNumber: 12 })),
    runSnapshotCommit: vi.fn(async () => ({ committedCount: 1, failedCount: 0, formalMemoryMutated: true })),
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
    listStagedSnapshots: vi.fn(async () => []),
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
      expect.objectContaining({ draftId: "draft_ch12_v2", archiveStaleDrafts: true, commitStagedSnapshot: false }),
    )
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
  })
})
