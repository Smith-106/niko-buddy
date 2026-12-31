import { describe, expect, it } from "vitest"
import { createEmptyDecisionGate } from "../chapter/deep-chapter-decision-gates"
import type { DraftAutoArmStatus } from "../governance/auto-arm-status"
import {
  getExternalDraftRevisionCount,
  isActiveChatDeepChapterSession,
  markExternalDraftAcceptedInStatusWithUpdater,
  recordArcSettlementWithUpdater,
  setCanonMigrationModeWithUpdater,
  syncExternalDraftToSessionStatusWithUpdater,
  type ExternalStatusDeps,
  type ExternalStatusUpdater,
} from "./novel-session-status-external"
import type { NovelSessionStatus } from "../novel-session-status"
import { createBaseStatus } from "../kernel/novel-status-construction"

const NOW = "2026-06-01T12:00:00.000Z"

function makeDeps(): ExternalStatusDeps {
  return {
    createSessionId: (now = new Date(NOW)) => `sess-${now.toISOString().slice(0, 10)}`,
    draftArtifactPath: (pp, id) => `${pp}/.novel/drafts/${id}.json`,
  }
}

function makeUpdater(initial: NovelSessionStatus | null): {
  updater: ExternalStatusUpdater
  getCurrent: () => NovelSessionStatus | null
} {
  let current = initial
  const updater: ExternalStatusUpdater = async (_projectPath, mutator) => {
    const next = await mutator(current)
    if (next !== null) {
      current = next
    }
    return next
  }
  return {
    updater,
    getCurrent: () => current,
  }
}

function makeStatus(overrides: Partial<NovelSessionStatus> = {}): NovelSessionStatus {
  const base = createBaseStatus(
    {
      projectPath: "/proj",
      conversationId: "conv-1",
      userRequest: "写第一章",
      chapterNumber: 1,
    },
    "sess-1",
    "2026-06-01T00:00:00.000Z",
    "/proj/.novel/drafts/conv-1.json",
  )
  return {
    ...base,
    ...overrides,
    current_task: {
      ...base.current_task,
      ...(overrides.current_task ?? {}),
    },
    draft: {
      ...base.draft,
      ...(overrides.draft ?? {}),
    },
  }
}

function makeAutoArm(): DraftAutoArmStatus {
  return {
    armed: true,
    target: "ready",
    reason: "gates_passed",
    decidedAt: NOW,
    gateSnapshot: { consistency: "pass", anti_ai: "pass", quality: "pass" },
  }
}

describe("novel-session-status-external", () => {
  describe("isActiveChatDeepChapterSession", () => {
    it("covers null, non-running, path matching, and draft statuses", () => {
      expect(isActiveChatDeepChapterSession(null)).toBe(false)
      expect(isActiveChatDeepChapterSession(makeStatus({ status: "completed" }))).toBe(false)
      expect(
        isActiveChatDeepChapterSession(
          makeStatus({ draft: { ...makeStatus().draft, file_path: "/proj/.qm-drafts/ext.md" } }),
        ),
      ).toBe(false)
      expect(
        isActiveChatDeepChapterSession(
          makeStatus({ draft: { ...makeStatus().draft, file_path: undefined as unknown as string } }),
        ),
      ).toBe(false)
      expect(
        isActiveChatDeepChapterSession(
          makeStatus({ draft: { ...makeStatus().draft, file_path: "C:\\proj\\.novel\\drafts\\conv-1.json", draft_status: "ready" } }),
        ),
      ).toBe(true)
      expect(
        isActiveChatDeepChapterSession(
          makeStatus({ draft: { ...makeStatus().draft, file_path: "/proj/.novel/drafts/conv-1.json", draft_status: "pending" } }),
        ),
      ).toBe(true)
      expect(
        isActiveChatDeepChapterSession(
          makeStatus({ draft: { ...makeStatus().draft, file_path: "/proj/.novel/drafts/conv-1.json", draft_status: "accepted" } }),
        ),
      ).toBe(false)
    })
  })

  describe("getExternalDraftRevisionCount", () => {
    it("returns integer >= 0 or falls back to 0", () => {
      expect(getExternalDraftRevisionCount(null, "ch-1")).toBe(0)
      expect(getExternalDraftRevisionCount(makeStatus(), "ch-1")).toBe(0)
      expect(
        getExternalDraftRevisionCount(
          makeStatus({
            external_draft_revisions: {
              neg: -1,
              flt: 1.5,
              nanVal: Number.NaN,
              strVal: "2" as unknown as number,
              zero: 0,
              valid: 4,
            },
          }),
          "missing",
        ),
      ).toBe(0)
      const rich = makeStatus({
        external_draft_revisions: {
          neg: -1,
          flt: 1.5,
          strVal: "2" as unknown as number,
          zero: 0,
          valid: 4,
        },
      })
      expect(getExternalDraftRevisionCount(rich, "neg")).toBe(0)
      expect(getExternalDraftRevisionCount(rich, "flt")).toBe(0)
      expect(getExternalDraftRevisionCount(rich, "strVal")).toBe(0)
      expect(getExternalDraftRevisionCount(rich, "zero")).toBe(0)
      expect(getExternalDraftRevisionCount(rich, "valid")).toBe(4)
    })
  })

  describe("syncExternalDraftToSessionStatusWithUpdater", () => {
    it("initializes status when existing is null with optional fields omitted", async () => {
      const { updater } = makeUpdater(null)
      const res = await syncExternalDraftToSessionStatusWithUpdater(
        {
          projectPath: "/proj",
          draftId: "ext-1",
          draftPath: "C:\\proj\\.qm-drafts\\ext-1.md",
          chapterName: "第一章",
        },
        updater,
        makeDeps(),
      )
      expect(res?.status).toBe("running")
      expect(res?.current_task.conversation_id).toBe("mcp:chapter.write")
      expect(res?.external_draft_revisions).toBeUndefined()
      expect(res?.external_draft_states?.["ext-1"]).toMatchObject({
        draft_id: "ext-1",
        file_path: "C:/proj/.qm-drafts/ext-1.md",
        draft_status: "pending",
      })
    })

    it("initializes revisions on null status when targetKey and chapterNumber are provided", async () => {
      const { updater } = makeUpdater(null)
      const res = await syncExternalDraftToSessionStatusWithUpdater(
        {
          projectPath: "/proj",
          draftId: "ext-2",
          draftPath: "/proj/.qm-drafts/ext-2.md",
          chapterName: "第二章",
          chapterNumber: 2,
          targetKey: "ch:2",
          sourceConversationId: "",
          nowIso: NOW,
        },
        updater,
        makeDeps(),
      )
      expect(res?.current_task.conversation_id).toBe("mcp:chapter.write")
      expect(res?.external_draft_revisions).toEqual({ "ch:2": 0 })
      expect(res?.external_draft_states?.["ext-2"]?.revision_round).toBe(0)
      expect(res?.external_draft_states?.["ext-2"]?.chapter_number).toBe(2)
    })

    it("preserves active chat main slot and merges external draft state with and without targetKey", async () => {
      const active = makeStatus({
        external_draft_revisions: { "ch:1": 1 },
      })
      const withKey = makeUpdater(active)
      const resWithKey = await syncExternalDraftToSessionStatusWithUpdater(
        {
          projectPath: "/proj",
          draftId: "ext-a",
          draftPath: "/proj/.qm-drafts/ext-a.md",
          chapterName: "番外",
          targetKey: "ch:1",
          sourceConversationId: "mcp:custom",
          nowIso: NOW,
        },
        withKey.updater,
        makeDeps(),
      )
      expect(resWithKey?.draft.draft_id).toBe("conv-1")
      expect(resWithKey?.external_draft_revisions).toEqual({ "ch:1": 2 })

      const withoutKey = makeUpdater(makeStatus())
      const resNoKey = await syncExternalDraftToSessionStatusWithUpdater(
        {
          projectPath: "/proj",
          draftId: "ext-b",
          draftPath: "/proj/.qm-drafts/ext-b.md",
          chapterName: "无键",
          nowIso: NOW,
        },
        withoutKey.updater,
        makeDeps(),
      )
      expect(resNoKey?.external_draft_revisions).toBeUndefined()
      expect(resNoKey?.external_draft_states?.["ext-b"]?.draft_id).toBe("ext-b")
    })

    it("rebinds non-active existing session, clamps/advances revisionRound, and deletes draft_auto_arm", async () => {
      const completed = makeStatus({
        status: "completed",
        draft_auto_arm: makeAutoArm(),
        external_draft_revisions: { "ch:3": 3 },
      })
      const state1 = makeUpdater(completed)
      const clamped = await syncExternalDraftToSessionStatusWithUpdater(
        {
          projectPath: "/proj",
          draftId: "ext-c",
          draftPath: "/proj/.qm-drafts/ext-c.md",
          chapterName: "第三章",
          chapterNumber: 3,
          targetKey: "ch:3",
          revisionRound: 1,
          nowIso: NOW,
        },
        state1.updater,
        makeDeps(),
      )
      expect(clamped?.status).toBe("running")
      expect(clamped?.draft.draft_id).toBe("ext-c")
      expect(clamped?.draft_auto_arm).toBeUndefined()
      expect(clamped?.external_draft_revisions).toEqual({ "ch:3": 3 })

      const state2 = makeUpdater(clamped)
      const bumped = await syncExternalDraftToSessionStatusWithUpdater(
        {
          projectPath: "/proj",
          draftId: "ext-c",
          draftPath: "/proj/.qm-drafts/ext-c.md",
          chapterName: "第三章",
          targetKey: "ch:3",
          revisionRound: 5,
          nowIso: NOW,
        },
        state2.updater,
        makeDeps(),
      )
      expect(bumped?.external_draft_revisions).toEqual({ "ch:3": 5 })

      const state3 = makeUpdater(makeStatus({ status: "completed" }))
      const noRev = await syncExternalDraftToSessionStatusWithUpdater(
        {
          projectPath: "/proj",
          draftId: "ext-d",
          draftPath: "/proj/.qm-drafts/ext-d.md",
          chapterName: "无修订键",
          nowIso: NOW,
        },
        state3.updater,
        makeDeps(),
      )
      expect(noRev?.external_draft_revisions).toBeUndefined()
    })
  })

  describe("markExternalDraftAcceptedInStatusWithUpdater", () => {
    it("initializes null status across draftId / chapterNumber / external entry branches", async () => {
      // draftId omitted + non-positive chapterNumber => "external-draft" & formal path fallback
      const s1 = makeUpdater(null)
      const r1 = await markExternalDraftAcceptedInStatusWithUpdater(
        {
          projectPath: "/proj///",
          formalChapterPath: "C:\\proj\\chapters\\c0.md",
          chapterNumber: 0,
        },
        s1.updater,
        makeDeps(),
      )
      expect(r1?.draft.draft_id).toBe("external-draft")
      expect(r1?.draft.file_path).toBe("C:/proj/chapters/c0.md")
      expect(r1?.current_task.user_request).toBe("采纳外部草稿")
      expect(r1?.chase_debt?.debts).toEqual([])

      // draftId omitted + valid chapterNumber => "chapter-3" + chapterName
      const s2 = makeUpdater(null)
      const r2 = await markExternalDraftAcceptedInStatusWithUpdater(
        {
          projectPath: "/proj/",
          formalChapterPath: "/proj/chapters/c3.md",
          chapterNumber: 3,
          chapterName: "第三章",
          finalChapterContent: `${"叙事铺垫".repeat(60)}他推开门，身后却响起一声疑问？`,
          nowIso: NOW,
        },
        s2.updater,
        makeDeps(),
      )
      expect(r2?.draft.draft_id).toBe("chapter-3")
      expect(r2?.external_draft_states).toBeUndefined()
      expect(r2?.chase_debt).toBeDefined()

      // draftId present without chapterName/chapterNumber but with targetKey
      const s3 = makeUpdater(null)
      const r3 = await markExternalDraftAcceptedInStatusWithUpdater(
        {
          projectPath: "/proj",
          draftId: "ext-3",
          formalChapterPath: "/proj/chapters/special.md",
          targetKey: "special-slot",
          nowIso: NOW,
        },
        s3.updater,
        makeDeps(),
      )
      expect(r3?.draft.draft_id).toBe("ext-3")
      expect(r3?.external_draft_states?.["ext-3"]).toMatchObject({
        draft_id: "ext-3",
        target_key: "special-slot",
        draft_status: "accepted",
      })

      // draftId present with chapterNumber & chapterName on missing status (creates new entry with all fields)
      const s4 = makeUpdater(null)
      const r4 = await markExternalDraftAcceptedInStatusWithUpdater(
        {
          projectPath: "/proj",
          draftId: "ext-4",
          formalChapterPath: "/proj/chapters/c4.md",
          chapterNumber: 4,
          chapterName: "第四章",
          nowIso: NOW,
        },
        s4.updater,
        makeDeps(),
      )
      expect(r4?.external_draft_states?.["ext-4"]).toMatchObject({
        chapter_number: 4,
        chapter_name: "第四章",
        target_key: "chapter:4",
      })
    })

    it("keeps active chat session running when draftId differs or is absent, and completes when matched", async () => {
      // activeChat true + draftId differs (or omitted)
      const active = makeStatus({
        external_draft_revisions: { "chapter:5": 2, keep: 1 },
        pending_rewrites: [4, 5],
        external_draft_states: {
          "ext-5": {
            draft_id: "ext-5",
            file_path: "/proj/.qm-drafts/ext-5.md",
            draft_status: "pending",
            decision_gates: {
              consistency: createEmptyDecisionGate(),
              anti_ai: createEmptyDecisionGate(),
              quality: createEmptyDecisionGate(),
              overall: "pending",
            },
            updated_at: "2026-06-01T00:00:00.000Z",
          },
        },
        chase_debt: { debts: [], debt_events: [], updated_at: "2026-06-01T00:00:00.000Z" },
      })
      const s1 = makeUpdater(active)
      const r1 = await markExternalDraftAcceptedInStatusWithUpdater(
        {
          projectPath: "/proj",
          draftId: "ext-5",
          formalChapterPath: "/proj/chapters/c5.md",
          chapterNumber: 5,
          chapterName: "第五章",
          nowIso: NOW,
        },
        s1.updater,
        makeDeps(),
      )
      expect(r1?.status).toBe("running")
      expect(r1?.external_draft_revisions).toEqual({ keep: 1 })
      expect(r1?.pending_rewrites).toEqual([4])
      expect(r1?.external_draft_states?.["ext-5"]).toMatchObject({
        draft_status: "accepted",
        chapter_number: 5,
        chapter_name: "第五章",
        formal_chapter_path: "/proj/chapters/c5.md",
      })

      // activeChat true + optional maps omitted + prevEntry updated without chapterNumber/chapterName
      const activeMin = makeStatus({
        external_draft_states: {
          "ext-min": {
            draft_id: "ext-min",
            file_path: "/proj/.qm-drafts/ext-min.md",
            draft_status: "pending",
            decision_gates: {
              consistency: createEmptyDecisionGate(),
              anti_ai: createEmptyDecisionGate(),
              quality: createEmptyDecisionGate(),
              overall: "pending",
            },
            updated_at: "2026-06-01T00:00:00.000Z",
          },
        },
      })
      const s2 = makeUpdater(activeMin)
      const r2 = await markExternalDraftAcceptedInStatusWithUpdater(
        {
          projectPath: "/proj",
          draftId: "ext-min",
          formalChapterPath: "/proj/chapters/min.md",
          nowIso: NOW,
        },
        s2.updater,
        makeDeps(),
      )
      expect(r2?.status).toBe("running")
      expect(r2?.external_draft_revisions).toBeUndefined()

      // activeChat true + matching draftId falls through to completion
      const s3 = makeUpdater(makeStatus())
      const r3 = await markExternalDraftAcceptedInStatusWithUpdater(
        {
          projectPath: "/proj",
          draftId: "conv-1",
          formalChapterPath: "/proj/chapters/c1.md",
          nowIso: NOW,
        },
        s3.updater,
        makeDeps(),
      )
      expect(r3?.status).toBe("completed")
      expect(r3?.draft.file_path).toBe("/proj/.novel/drafts/conv-1.json")
    })

    it("handles non-active completion fallback for draftId/chapterNumber/revisions/pending_rewrites", async () => {
      const completed = makeStatus({
        status: "completed",
        external_draft_revisions: { other: 1 },
        pending_rewrites: [8],
      })
      const s1 = makeUpdater(completed)
      const r1 = await markExternalDraftAcceptedInStatusWithUpdater(
        {
          projectPath: "/proj",
          draftId: "different-id",
          formalChapterPath: "/proj/chapters/c2.md",
          chapterNumber: 2,
          nowIso: NOW,
        },
        s1.updater,
        makeDeps(),
      )
      expect(r1?.draft.draft_id).toBe("different-id")
      expect(r1?.draft.file_path).toBe("/proj/.qm-drafts/different-id.md")
      expect(r1?.external_draft_revisions).toEqual({ other: 1 })
      expect(r1?.pending_rewrites).toEqual([8])

      const s2 = makeUpdater(makeStatus({ status: "paused" }))
      const r2 = await markExternalDraftAcceptedInStatusWithUpdater(
        {
          projectPath: "/proj",
          formalChapterPath: "/proj/chapters/c1.md",
          nowIso: NOW,
        },
        s2.updater,
        makeDeps(),
      )
      expect(r2?.draft.draft_id).toBe("conv-1")
      expect(r2?.current_task.chapter_number).toBe(1)
    })
  })

  describe("setCanonMigrationModeWithUpdater", () => {
    it("covers missing status (createIfMissing false/true), invalid now, onlyIfUnset, and idempotency", async () => {
      const deps = makeDeps()
      const sNull = makeUpdater(null)
      expect(await setCanonMigrationModeWithUpdater("/proj", "dual", sNull.updater, deps)).toBeNull()

      const sCreate = makeUpdater(null)
      const created = await setCanonMigrationModeWithUpdater("/proj", "dual", sCreate.updater, deps, {
        createIfMissing: true,
        now: "invalid-date",
      })
      expect(created?.canon_migration).toBe("dual")

      const sOnlyUnsetSkip = makeUpdater(makeStatus({ canon_migration: "dual" }))
      expect(
        await setCanonMigrationModeWithUpdater("/proj", "shadow", sOnlyUnsetSkip.updater, deps, {
          onlyIfUnset: true,
        }),
      ).toBeNull()

      const sSame = makeUpdater(makeStatus({ canon_migration: "shadow" }))
      expect(
        await setCanonMigrationModeWithUpdater("/proj", "shadow", sSame.updater, deps),
      ).toBeNull()

      const sUpdateUnset = makeUpdater(makeStatus())
      const updatedUnset = await setCanonMigrationModeWithUpdater("/proj", "dual", sUpdateUnset.updater, deps, {
        onlyIfUnset: true,
        now: NOW,
      })
      expect(updatedUnset?.canon_migration).toBe("dual")

      const sUpdate = makeUpdater(makeStatus({ canon_migration: "legacy" }))
      const updated = await setCanonMigrationModeWithUpdater("/proj", "shadow", sUpdate.updater, deps, {
        now: NOW,
      })
      expect(updated?.canon_migration).toBe("shadow")
    })
  })

  describe("recordArcSettlementWithUpdater", () => {
    it("handles missing/existing status, invalid/omitted now, flag subsets, and bookCompleted", async () => {
      const deps = makeDeps()
      // existing === null + no flag update + no bookCompleted + omitted now
      const s1 = makeUpdater(null)
      const r1 = await recordArcSettlementWithUpdater(
        { projectPath: "/proj", settlementKey: "arc-1" },
        s1.updater,
        deps,
      )
      expect(r1?.status).toBe("completed")
      expect(r1?.arc_settlement_completed).toBeUndefined()
      expect(r1?.book_completed).toBeUndefined()

      // existing === null + arcReview + bookCompleted + invalid now
      const s2 = makeUpdater(null)
      const r2 = await recordArcSettlementWithUpdater(
        {
          projectPath: "/proj",
          settlementKey: "arc-1",
          arcReview: true,
          bookCompleted: true,
          now: "not-a-timestamp",
        },
        s2.updater,
        deps,
      )
      expect(r2?.arc_settlement_completed?.["arc-1"]).toMatchObject({ arc_review: true })
      expect(r2?.book_completed).toBe(true)

      // existing !== null + merge prevEntry for arcSummary & volumeSummary + bookCompleted false
      const s3 = makeUpdater(r2)
      const r3 = await recordArcSettlementWithUpdater(
        {
          projectPath: "/proj",
          settlementKey: "arc-1",
          arcSummary: false,
          volumeSummary: true,
          bookCompleted: false,
          now: NOW,
        },
        s3.updater,
        deps,
      )
      expect(r3?.arc_settlement_completed?.["arc-1"]).toMatchObject({
        arc_review: true,
        arc_summary: false,
        volume_summary: true,
        updated_at: NOW,
      })
      expect(r3?.book_completed).toBe(false)

      // existing !== null + no flag updates keeps prevEntry, omits bookCompleted
      const s4 = makeUpdater(r3)
      const r4 = await recordArcSettlementWithUpdater(
        { projectPath: "/proj", settlementKey: "arc-1", now: NOW },
        s4.updater,
        deps,
      )
      expect(r4?.arc_settlement_completed?.["arc-1"]?.volume_summary).toBe(true)
    })

    it("Issue #207-3: 章节采纳转正与开启重制周期时归档清空该章旧 external_draft_review_history 与 external_draft_fuse_extensions", async () => {
      const preAccept = makeStatus({
        external_draft_revisions: { "chapter:12": 5, "chapter:13": 2 },
        external_draft_fuse_extensions: { "chapter:12": 5, "chapter:13": 5 },
        external_draft_review_history: {
          "chapter:12": [
            { round: 4, p0Passed: true, overallScore: 8.6, updatedAt: "2026-06-01T00:00:00.000Z" },
            { round: 5, p0Passed: true, overallScore: 7.9, updatedAt: "2026-06-01T00:01:00.000Z" },
          ],
          "chapter:13": [
            { round: 2, p0Passed: true, overallScore: 8.2, updatedAt: "2026-06-01T00:02:00.000Z" },
          ],
        },
      })
      const acceptState = makeUpdater(preAccept)
      const accepted = await markExternalDraftAcceptedInStatusWithUpdater(
        {
          projectPath: "/proj",
          draftId: "draft_ch12",
          formalChapterPath: "/proj/chapters/ch12.md",
          chapterNumber: 12,
          chapterName: "第12章 终局",
          nowIso: NOW,
        },
        acceptState.updater,
        makeDeps(),
      )
      expect(accepted?.external_draft_review_history?.["chapter:12"]).toBeUndefined()
      expect(accepted?.external_draft_fuse_extensions?.["chapter:12"]).toBeUndefined()
      // 不误伤其他未采纳章节
      expect(accepted?.external_draft_review_history?.["chapter:13"]).toHaveLength(1)
      expect(accepted?.external_draft_fuse_extensions?.["chapter:13"]).toBe(5)

      // 历史旧盘残余 chapter:12 的评审/放行记录（无 revisions 计数）在开启重制新草稿时同步清零
      const staleRemake = makeStatus({
        external_draft_revisions: { "chapter:13": 1 },
        external_draft_fuse_extensions: { "chapter:12": 5, "chapter:13": 5 },
        external_draft_review_history: {
          "chapter:12": [
            { round: 5, p0Passed: false, updatedAt: "2026-06-01T00:00:00.000Z" },
          ],
          "chapter:13": [
            { round: 1, p0Passed: true, overallScore: 8.1, updatedAt: "2026-06-01T00:02:00.000Z" },
          ],
        },
      })
      const remakeState = makeUpdater(staleRemake)
      const remade = await syncExternalDraftToSessionStatusWithUpdater(
        {
          projectPath: "/proj",
          draftId: "draft_ch12_remake_1",
          draftPath: "/proj/.qm-drafts/draft_ch12_remake_1.md",
          chapterName: "第12章 终局重制.md",
          chapterNumber: 12,
          targetKey: "chapter:12",
          nowIso: NOW,
        },
        remakeState.updater,
        makeDeps(),
      )
      expect(remade?.external_draft_revisions?.["chapter:12"]).toBe(0)
      expect(remade?.external_draft_review_history?.["chapter:12"]).toBeUndefined()
      expect(remade?.external_draft_fuse_extensions?.["chapter:12"]).toBeUndefined()
      expect(remade?.external_draft_review_history?.["chapter:13"]).toHaveLength(1)
    })
  })
})
