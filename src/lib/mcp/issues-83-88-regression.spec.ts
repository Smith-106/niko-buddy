// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Issues #83–#88 端到端回归测试集：
 * - #83：历史章重放 `sync_snapshot_to_memory` 时序单调护栏（不倒退角色状态、不触发裸名覆盖、传 historicalReplay 跳过旧实体清理）
 * - #84：`buildStructuredMemoryDocuments` 过滤裸角色名、消费 `characterDetails` 并融合权威 `liveCharacterStates`
 * - #85：`reconcileArchivedDraftsInStatusWithUpdater` / `runDraftArchive` 同步清理 `external_draft_states` + `compactCharacterChapterSnapshots` + `pruneTerminalPromotionRecords`
 * - #86：`QM/` 书库知识库路径统一（`resolveProjectKnowledgeDirName`、`toProjectKnowledgeDisplayPath`、`concept -> concepts` 子目录）
 * - #87：`runSnapshotPruneOrphans`（含 `dryRun` 与实删）+ `workflow.settle_arc` 里程碑自动备份钩子
 * - #88：`appendWikiMilestoneLog`、`syncWikiOverviewProgress` 幂等保鲜（保留手工正文）+ `conflicts.md` 融合 `fold-conflicts.jsonl`
 */

import { describe, expect, it, vi } from "vitest"
import {
  appendWikiMilestoneLog,
  entitySubdirFromTags,
  entitySubdirOf,
  resolveProjectKnowledgeDirName,
  syncWikiOverviewProgress,
  toProjectKnowledgeDisplayPath,
} from "@/lib/novel/canon"
import {
  applyCharacterStateChangesToStore,
  retryFailedProjections,
  type ChapterSnapshot,
} from "@/lib/novel/chapter"
import {
  compactCharacterChapterSnapshots,
  createEmptyCharacterStateStore,
  type CharacterState,
  type CharacterStateStore,
} from "@/lib/novel/character"
import {
  reconcileArchivedDraftsInStatusWithUpdater,
  type NovelSessionStatus,
} from "@/lib/novel/control-plane"
import {
  buildStructuredMemoryDocuments,
  emptyLedger,
  pruneTerminalPromotionRecords,
  type PromotionRecord,
} from "@/lib/novel/memory"
import { runDraftArchive } from "./governance-tools"
import { runSnapshotPruneOrphans } from "./snapshot-staging-tool"
import { runWorkflowSettleArc } from "./workflow-settle-arc-tool"

function makeSnapshot(partial: Partial<ChapterSnapshot> & { chapterNumber: number }): ChapterSnapshot {
  return {
    chapterId: `ch-${partial.chapterNumber}`,
    chapterTitle: `第${partial.chapterNumber}章`,
    summary: `第 ${partial.chapterNumber} 章摘要`,
    characters: [],
    locations: [],
    organizations: [],
    items: [],
    events: [],
    characterStateChanges: [],
    relationshipChanges: [],
    foreshadowingChanges: [],
    timelineEvents: [],
    newCanonFacts: [],
    conflicts: [],
    endingHook: "",
    graphNodes: [],
    graphEdges: [],
    knowledgeChanges: [],
    entityIsNew: {},
    validationWarnings: [],
    ...partial,
  }
}

describe("Issue #83: 历史章重放时序护栏与防裸名覆盖", () => {
  it("applyCharacterStateChangesToStore 拒绝历史章覆写最新章状态并过滤裸角色名", () => {
    const store = createEmptyCharacterStateStore()
    store.characters.push({
      characterName: "周守业",
      currentLocation: "丙字号账房",
      status: "第63章已掌握暗账线索并晋升炼气四层",
      equipment: ["青铜算盘"],
      abilities: ["灵算"],
      relationships: {},
      lastUpdatedChapter: 63,
      lastSeenChapter: 63,
      lastUpdatedAt: "2026-12-28T00:00:00.000Z",
    })

    const oldCh28 = makeSnapshot({
      chapterNumber: 28,
      characterStateChanges: [
        "周守业：第28章仍在外门杂役处受压",
        "周守业",
        "赵长老：第28章闭关筹谋",
        "李四",
      ],
      characterDetails: {
        李四: { identity: "配角", faction: "外门账房", goals: "稳妥查账", arcChange: "第28章初入外门账房" },
      },
    })

    applyCharacterStateChangesToStore(store, oldCh28, undefined, { now: "2026-12-28T01:00:00.000Z" })

    const zhou = store.characters.find((c) => c.characterName === "周守业")!
    expect(zhou.status).toBe("第63章已掌握暗账线索并晋升炼气四层")
    expect(zhou.lastUpdatedChapter).toBe(63)
    expect(zhou.lastSeenChapter).toBe(63)

    // 新角色（历史章首次出现且 store 中不存在）仍可补录，且 characterDetails.arcChange 被消费
    expect(store.characters.find((c) => c.characterName === "赵长老")?.status).toBe("第28章闭关筹谋")
    expect(store.characters.find((c) => c.characterName === "李四")?.status).toBe("第28章初入外门账房")

    // 同章或更新章的裸角色名同样不可覆写既有状态
    const ch64Bare = makeSnapshot({
      chapterNumber: 64,
      characterStateChanges: ["周守业", "周守业："],
    })
    applyCharacterStateChangesToStore(store, ch64Bare)
    expect(store.characters.find((c) => c.characterName === "周守业")?.status).toBe(
      "第63章已掌握暗账线索并晋升炼气四层",
    )
  })

  it("retryFailedProjections 重放历史章 sync_snapshot_to_memory 时必传 historicalReplay 且禁清旧实体", async () => {
    const ledger = emptyLedger()
    ledger.chapters["28"] = {
      sync_snapshot_to_memory: {
        projection: "sync_snapshot_to_memory",
        category: "fold_rebuildable",
        status: "failed",
        updated_at: "2026-12-28T00:00:00.000Z",
        last_error: "graph_entity_pages",
      },
    }
    const syncMemory = vi.fn().mockResolvedValue({
      writtenEntityPaths: [],
      memoryPagePaths: [],
      memorySyncedAt: "2026-12-28T00:00:00.000Z",
      driftSuspected: [],
      failedProjections: [],
    })

    const res = await retryFailedProjections(
      "/book",
      { chapterNumber: 28, projection: "sync_snapshot_to_memory" },
      {
        loadLedger: vi.fn().mockResolvedValue(ledger),
        mergeLedgerDelta: vi.fn().mockResolvedValue(ledger),
        listCommittedSnapshots: vi.fn().mockResolvedValue([1, 28, 63]),
        loadChapterSnapshot: vi.fn().mockResolvedValue(makeSnapshot({ chapterNumber: 28 })),
        syncMemory,
      },
    )

    expect(res.ok).toBe(true)
    expect(res.healed).toHaveLength(1)
    expect(syncMemory).toHaveBeenCalledWith(
      "/book",
      expect.objectContaining({ chapterNumber: 28 }),
      undefined,
      { historicalReplay: true, allowSupersededCleanup: false },
    )
  })
})

describe("Issue #84 & #88: character-states.md 与 conflicts.md 结构化重建", () => {
  it("拒绝裸角色名、消费 characterDetails 并合并 liveCharacterStates 与 fold-conflicts.jsonl", () => {
    const snapshots = [
      makeSnapshot({
        chapterNumber: 12,
        characters: ["周守业", "沈青河"],
        characterStateChanges: ["周守业", "沈青河："],
        characterDetails: {
          沈青河: { identity: "执事", faction: "宗门外务", goals: "追查暗账", arcChange: "第12章开始怀疑暗账流向" },
        },
        conflicts: ["外门灵石账目亏空"],
      }),
    ]
    const liveCharacterStates: CharacterStateStore = {
      ...createEmptyCharacterStateStore(),
      characters: [
        {
          characterName: "周守业",
          currentLocation: "丙字号账房",
          status: "以合规账册反制长老查账",
          equipment: ["算盘"],
          abilities: [],
          relationships: {},
          cultivation: { system: "灵脉修仙", realm: "炼气期", stage: "四层" },
          lastUpdatedChapter: 63,
          lastSeenChapter: 63,
          lastUpdatedAt: "2026-12-28T00:00:00.000Z",
        },
      ],
    }

    const docs = buildStructuredMemoryDocuments(snapshots, {
      liveCharacterStates,
      foldConflicts: [
        {
          chapter: 62,
          domain: "character",
          entity: "周守业",
          field: "status",
          summary: "手工覆写优先于旧快照",
          resolution: "actual-first",
        },
      ],
    })

    const charDoc = docs["character-states.md"]
    expect(charDoc).not.toContain("当前状态：周守业")
    expect(charDoc).not.toContain("当前状态：沈青河")
    expect(charDoc).toContain("以合规账册反制长老查账")
    expect(charDoc).toContain("当前位置：丙字号账房")
    expect(charDoc).toContain("修炼境界：灵脉修仙·炼气期（四层）")
    expect(charDoc).toContain("最近更新：第63章")
    expect(charDoc).toContain("第12章开始怀疑暗账流向")

    const conflictsDoc = docs["conflicts.md"]
    expect(conflictsDoc).toContain("外门灵石账目亏空")
    expect(conflictsDoc).toContain("## 投影折叠冲突仲裁日志")
    expect(conflictsDoc).toContain("`character/周守业/status`：手工覆写优先于旧快照［决议：actual-first］")
  })
})

describe("Issue #85: status.json 归档同步裁剪与长篇 JSON 体积治理", () => {
  it("reconcileArchivedDraftsInStatusWithUpdater 移除已归档与幽灵 pending 条目并裁剪历史 accepted", async () => {
    const passGate = {
      status: "passed" as const,
      verdict: "pass" as const,
      findings: [],
      repair_suggestions: [],
      retry_count: 0,
    }
    const passGates = {
      consistency: passGate,
      anti_ai: passGate,
      quality: passGate,
      overall: "pass" as const,
    }
    const externalStates: NonNullable<NovelSessionStatus["external_draft_states"]> = {}
    for (let i = 1; i <= 25; i += 1) {
      externalStates[`acc-${i}`] = {
        draft_id: `acc-${i}`,
        file_path: `/book/.qm-drafts/acc-${i}.md`,
        draft_status: "accepted",
        decision_gates: passGates,
        updated_at: `2026-12-${String(i).padStart(2, "0")}T00:00:00.000Z`,
        accepted_at: `2026-12-${String(i).padStart(2, "0")}T00:00:00.000Z`,
      }
    }
    externalStates["archived-1"] = {
      draft_id: "archived-1",
      file_path: "/book/.qm-drafts/archived-1.md",
      draft_status: "pending",
      decision_gates: passGates,
      updated_at: "2026-12-26T00:00:00.000Z",
    }
    externalStates["ghost-pending"] = {
      draft_id: "ghost-pending",
      file_path: "/book/.qm-drafts/ghost-pending.md",
      draft_status: "pending",
      decision_gates: passGates,
      updated_at: "2026-12-26T00:00:00.000Z",
    }
    externalStates["active-64"] = {
      draft_id: "active-64",
      file_path: "/book/.qm-drafts/active-64.md",
      draft_status: "pending",
      decision_gates: passGates,
      updated_at: "2026-12-27T00:00:00.000Z",
    }

    const baseStatus = {
      schema_version: "1",
      session_id: "s-1",
      project_path: "/book",
      status: "completed",
      active_step_index: 5,
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-27T00:00:00.000Z",
      current_task: {
        task_id: "t-1",
        conversation_id: "c-1",
        user_request: "test",
        checkpoint_stage: "completed",
        status: "completed",
      },
      draft: {
        draft_id: "acc-25",
        file_path: "/book/.qm-drafts/acc-25.md",
        draft_status: "accepted",
        checkpoint_stage: "after_review",
        updated_at: "2026-12-27T00:00:00.000Z",
      },
      decision_gates: {},
      evidence_refs: Array.from({ length: 90 }, (_, idx) => `/book/ev-${idx}.md`),
      external_draft_states: externalStates,
    } as unknown as NovelSessionStatus

    let saved: NovelSessionStatus | null = null
    const res = await reconcileArchivedDraftsInStatusWithUpdater(
      {
        projectPath: "/book",
        archivedDraftIds: ["archived-1"],
        activeDraftIds: ["active-64"],
        nowIso: "2026-12-28T00:00:00.000Z",
      },
      async (_pp, mutator) => {
        saved = await mutator(baseStatus)
        return saved
      },
    )

    expect(res).not.toBeNull()
    const nextStates = res!.external_draft_states!
    expect(nextStates["archived-1"]).toBeUndefined()
    expect(nextStates["ghost-pending"]).toBeUndefined()
    expect(nextStates["active-64"]).toBeDefined()
    const acceptedCount = Object.values(nextStates).filter((e) => e.draft_status === "accepted").length
    expect(acceptedCount).toBe(15)
    expect(res!.evidence_refs.length).toBe(60)
  })

  it("runDraftArchive 归档后触发 reconcileStatus 传入已归档与剩余活跃草稿列表", async () => {
    const reconcileStatus = vi.fn().mockResolvedValue({ status: "completed" })
    const res = await runDraftArchive(
      "/book",
      { archiveStale: true },
      {
        listChapters: vi.fn().mockResolvedValue([]),
        archiveStaleDrafts: vi.fn().mockResolvedValue({
          archivedIds: ["stale-1", "stale-2"],
          keptIds: ["live-1"],
          protectedReadyIds: [],
          skippedIds: [],
          auditLogPath: "/book/.qm-drafts/archive-audit.jsonl",
        }),
        listDrafts: vi.fn().mockResolvedValue([
          {
            id: "live-1",
            chapterName: "第64章",
            filePath: "/book/.qm-drafts/live-1.md",
            status: "draft",
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: "stale-1",
            chapterName: "第1章旧稿",
            filePath: "/book/.qm-drafts/stale-1.md",
            status: "failed",
            createdAt: 1,
            updatedAt: 1,
          },
        ] as never),
        reconcileStatus,
      },
    )

    expect(res.ok).toBe(true)
    expect(res.statusJsonReconciled).toBe(true)
    expect(reconcileStatus).toHaveBeenCalledWith({
      projectPath: "/book",
      archivedDraftIds: ["stale-1", "stale-2"],
      activeDraftIds: ["live-1"],
    })
  })

  it("compactCharacterChapterSnapshots 去重并裁剪超长篇切片且 pruneTerminalPromotionRecords 保留非终态并限制终态数", () => {
    const snapshots: NonNullable<CharacterState["chapterSnapshots"]> = {}
    for (let ch = 1; ch <= 30; ch += 1) {
      snapshots[String(ch)] = {
        chapterNumber: ch,
        currentLocation: ch <= 15 ? "外门" : "内门",
        status: ch <= 15 ? "外门蛰伏" : `内门历练-${ch}`,
        equipment: [],
        abilities: [],
      }
    }
    const char: CharacterState = {
      characterName: "周守业",
      currentLocation: "内门",
      status: "内门历练-30",
      equipment: [],
      abilities: [],
      relationships: {},
      lastUpdatedChapter: 30,
      lastUpdatedAt: "2026-12-28T00:00:00.000Z",
      chapterSnapshots: snapshots,
    }
    const compacted = compactCharacterChapterSnapshots(char, 12)
    const keys = Object.keys(compacted.chapterSnapshots!).map(Number).sort((a, b) => a - b)
    expect(keys.length).toBeLessThanOrEqual(12)
    expect(keys[0]).toBe(1)
    expect(keys[keys.length - 1]).toBe(30)

    const records: Record<string, PromotionRecord> = {
      "pending-1": {
        replayKey: "pending-1",
        status: "draft",
        acceptTimestamp: "2026-01-01T00:00:00.000Z",
        recordedAt: "2026-01-01T00:00:00.000Z",
      } as unknown as PromotionRecord,
    }
    for (let i = 1; i <= 240; i += 1) {
      records[`done-${i}`] = {
        replayKey: `done-${i}`,
        status: "promoted",
        acceptTimestamp: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
        recordedAt: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      } as unknown as PromotionRecord
    }
    const pruned = pruneTerminalPromotionRecords(records, 200)
    expect(pruned["pending-1"]).toBeDefined()
    expect(Object.keys(pruned).length).toBe(201)
  })
})

describe("Issue #86: QM/ 物理根目录识别与 concept 子目录映射", () => {
  it("仅 QM/ 存在时识别为 QM 并将逻辑 wiki/ 展示路径转为 QM/", async () => {
    const dirName = await resolveProjectKnowledgeDirName("C:/QM-BOOK/demo", {
      pathIsDirectory: async (p) => p === "C:/QM-BOOK/demo/QM",
    })
    expect(dirName).toBe("QM")
    expect(
      toProjectKnowledgeDisplayPath("C:/QM-BOOK/demo", "C:/QM-BOOK/demo/wiki/entities/characters/周守业.md", dirName),
    ).toBe("C:/QM-BOOK/demo/QM/entities/characters/周守业.md")
    expect(toProjectKnowledgeDisplayPath("C:/QM-BOOK/demo", "wiki/chapters/ch-001.md", dirName)).toBe(
      "QM/chapters/ch-001.md",
    )
    expect(entitySubdirOf("concept")).toBe("concepts")
    expect(entitySubdirFromTags(["concept"])).toBe("concepts")
  })
})

describe("Issue #87 & #88: 孤儿暂存清理、里程碑自动备份与活文档增量更新", () => {
  it("runSnapshotPruneOrphans 支持 dryRun 预览与实际清扫，绝不误删未入库暂存", async () => {
    const files = new Map<string, string>([
      [
        "/book/.novel/staging/snapshots/ch-10.json",
        JSON.stringify({ schemaVersion: 1, chapterNumber: 10, stagedAt: "2026-12-28", sha256: "a", snapshot: { summary: "10" } }),
      ],
      [
        "/book/.novel/staging/snapshots/ch-64.json",
        JSON.stringify({ schemaVersion: 1, chapterNumber: 64, stagedAt: "2026-12-28", sha256: "b", snapshot: { summary: "64" } }),
      ],
    ])
    const deleteFile = vi.fn(async (p: string) => {
      files.delete(p)
    })
    const deps = {
      listDirectory: async () =>
        [...files.keys()].map((p) => ({ name: p.split("/").pop()!, path: p, is_dir: false })),
      readFile: async (p: string) => files.get(p)!,
      deleteFile,
      listCommittedSnapshots: async () => [1, 10, 63],
    }

    const preview = await runSnapshotPruneOrphans("/book", { dryRun: true }, deps)
    expect(preview.ok).toBe(true)
    expect(preview.dryRun).toBe(true)
    expect(preview.orphanCount).toBe(1)
    expect(preview.cleanedCount).toBe(0)
    expect(preview.cleanedChapters).toEqual([10])
    expect(preview.remainingStagedChapters).toEqual([64])
    expect(deleteFile).not.toHaveBeenCalled()

    const exec = await runSnapshotPruneOrphans("/book", { dryRun: false }, deps)
    expect(exec.cleanedCount).toBe(1)
    expect(exec.cleanedChapters).toEqual([10])
    expect(deleteFile).toHaveBeenCalledTimes(1)
    expect(files.has("/book/.novel/staging/snapshots/ch-64.json")).toBe(true)
  })

  it("appendWikiMilestoneLog 幂等去重且 syncWikiOverviewProgress 保留手工正文", async () => {
    const vfs = new Map<string, string>([
      ["/book/wiki/overview.md", "# 我的书库\n\n这是作者手写的核心主题说明，绝不可被覆盖。\n"],
    ])
    const deps = {
      createDirectory: vi.fn(async () => {}),
      readFile: vi.fn(async (p: string) => {
        const val = vfs.get(p)
        if (val === undefined) throw new Error("ENOENT")
        return val
      }),
      writeFileAtomic: vi.fn(async (p: string, c: string) => {
        vfs.set(p, c)
      }),
    }

    const r1 = await appendWikiMilestoneLog(
      "/book",
      { kind: "chapter_accept", dedupeKey: "chapter-accept:ch-63", summary: "采纳第63章定稿", chapterNumber: 63, nowIso: "2026-12-28T00:00:00.000Z" },
      deps,
    )
    const r2 = await appendWikiMilestoneLog(
      "/book",
      { kind: "chapter_accept", dedupeKey: "chapter-accept:ch-63", summary: "重复提交", chapterNumber: 63, nowIso: "2026-12-28T01:00:00.000Z" },
      deps,
    )
    expect(r1.updated).toBe(true)
    expect(r2.updated).toBe(false)
    expect(vfs.get("/book/wiki/log.md")).toContain("采纳第63章定稿")

    await syncWikiOverviewProgress(
      "/book",
      { finalChapterCount: 63, latestChapterNumber: 63, latestChapterTitle: "风波骤起", nowIso: "2026-12-28T00:00:00.000Z" },
      deps,
    )
    await syncWikiOverviewProgress(
      "/book",
      { finalChapterCount: 64, latestChapterNumber: 64, latestChapterTitle: "新的开始", nowIso: "2026-12-29T00:00:00.000Z" },
      deps,
    )
    const overview = vfs.get("/book/wiki/overview.md")!
    expect(overview).toContain("这是作者手写的核心主题说明，绝不可被覆盖。")
    expect(overview).toContain("正式定稿章节数：64 章")
    expect(overview).not.toContain("正式定稿章节数：63 章")
  })

  it("runWorkflowSettleArc 结算后同步活文档并按需触发里程碑备份", async () => {
    const appendMilestoneLog = vi.fn().mockResolvedValue({ updated: true, path: "/book/wiki/log.md" })
    const syncOverviewProgress = vi.fn().mockResolvedValue({ updated: true, path: "/book/wiki/overview.md" })
    const triggerMilestoneBackup = vi.fn().mockResolvedValue(true)

    const res = await runWorkflowSettleArc(
      "/book",
      { chapterNumber: 30, volumeNumber: 1, arcReview: true, createBackup: true },
      {
        listChapters: vi.fn().mockResolvedValue([{ name: "ch-030.md", path: "/book/QM/chapters/ch-030.md" }]),
        loadOutlineModel: vi.fn().mockResolvedValue({ ok: false, model: null } as never),
        getChapterVolumes: vi.fn().mockResolvedValue([]),
        loadSegmentSummaries: vi.fn().mockResolvedValue({ arcs: {}, volumes: {}, updatedAt: "" } as never),
        saveSegmentSummaries: vi.fn().mockResolvedValue(true),
        recordArcSettlement: vi.fn().mockResolvedValue({
          arc_settlement_completed: { "v1-ch30": { arc_review: true, updated_at: "2026-12-28T00:00:00.000Z" } },
          book_completed: false,
        } as never),
        loadStoryCompass: vi.fn().mockResolvedValue({} as never),
        collectCompletionChecklistInput: vi.fn().mockResolvedValue({} as never),
        now: () => "2026-12-28T00:00:00.000Z",
        appendMilestoneLog,
        syncOverviewProgress,
        triggerMilestoneBackup,
      },
    )

    expect(res.statusJsonUpdated).toBe(true)
    expect(appendMilestoneLog).toHaveBeenCalledTimes(1)
    expect(syncOverviewProgress).toHaveBeenCalledTimes(1)
    expect(triggerMilestoneBackup).toHaveBeenCalledTimes(1)
  })
})
