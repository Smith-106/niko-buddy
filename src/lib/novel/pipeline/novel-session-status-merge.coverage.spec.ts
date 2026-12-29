// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { NovelSessionStatus } from "../novel-session-status"
import {
  MAX_STATUS_CAS_RETRIES,
  computeStatusCasRetryDelayMs,
  isStatusCasConflictError,
  mergeConcurrentStatusUpdates,
  runWithCasConflictRetry,
} from "./novel-session-status-merge"

function makeStatus(overrides: Partial<NovelSessionStatus> = {}): NovelSessionStatus {
  return {
    schema_version: 2,
    project_id: "book-1",
    updated_at: "2026-12-18T00:00:00.000Z",
    current_chapter: 1,
    active_stage: "drafting",
    evidence_refs: [],
    ...overrides,
  } as NovelSessionStatus
}

describe("novel-session-status-merge full branch coverage", () => {
  it("recognizes CAS conflict errors and clamps equal-jitter retry delays", () => {
    expect(MAX_STATUS_CAS_RETRIES).toBe(8)
    expect(isStatusCasConflictError(new Error("changed before staging"))).toBe(true)
    expect(isStatusCasConflictError("expected bytes mismatch")).toBe(true)
    expect(isStatusCasConflictError("STATUS_CAS_CONFLICT")).toBe(true)
    expect(isStatusCasConflictError("cas conflict detected")).toBe(true)
    expect(isStatusCasConflictError(new Error("permission denied"))).toBe(false)

    // Equal jitter bounds: [0.5 * base, base] with deterministic injected rng
    expect(computeStatusCasRetryDelayMs(-1, () => 1)).toBe(8)
    expect(computeStatusCasRetryDelayMs(0, () => 0)).toBe(4)
    expect(computeStatusCasRetryDelayMs(0, () => 1)).toBe(8)
    expect(computeStatusCasRetryDelayMs(2, () => 0)).toBe(16)
    expect(computeStatusCasRetryDelayMs(2, () => 1)).toBe(32)
    expect(computeStatusCasRetryDelayMs(99, () => 0)).toBe(200)
    expect(computeStatusCasRetryDelayMs(99, () => 1)).toBe(400)
    // Non-finite rng falls back to 0.5 -> Math.round(8 * 0.75) = 6
    expect(computeStatusCasRetryDelayMs(0, () => Number.NaN)).toBe(6)
    // Default Math.random stays strictly within [0.5*base, base]
    for (let i = 0; i < 20; i += 1) {
      const d = computeStatusCasRetryDelayMs(3)
      expect(d).toBeGreaterThanOrEqual(32)
      expect(d).toBeLessThanOrEqual(64)
    }
  })

  it("merges external_draft_states protecting terminal states, timestamps, and base diffs", () => {
    const baseEntry = {
      draft_id: "d1",
      file_path: ".novel/drafts/d1.md",
      chapter_name: "ch01.md",
      draft_status: "pending" as const,
      decision_gates: {
        consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pass",
      } as never,
      updated_at: "2026-12-18T01:00:00.000Z",
    }

    const base = makeStatus({
      external_draft_states: {
        d_same_changed: baseEntry,
        d_same_unchanged: baseEntry,
      },
    })
    const latest = makeStatus({
      updated_at: "2026-12-18T02:00:00.000Z",
      external_draft_states: {
        d_latest_term: { ...baseEntry, draft_status: "accepted", updated_at: "2026-12-18T01:00:00.000Z" },
        d_local_term: { ...baseEntry, draft_status: "pending", updated_at: "2026-12-18T03:00:00.000Z" },
        d_local_newer: { ...baseEntry, draft_status: "pending", updated_at: "2026-12-18T01:00:00.000Z" },
        d_latest_newer: { ...baseEntry, draft_status: "ready", updated_at: "2026-12-18T04:00:00.000Z" },
        d_same_changed: { ...baseEntry, chapter_name: "ch01.md" },
        d_same_unchanged: { ...baseEntry, chapter_name: "ch01-latest.md" },
        d_invalid_ts: { ...baseEntry, updated_at: "not-a-date-a" },
      },
    })
    const local = makeStatus({
      updated_at: "2026-12-18T01:30:00.000Z",
      external_draft_states: {
        d_local_only: { ...baseEntry, chapter_name: "ch09.md" },
        d_latest_term: { ...baseEntry, draft_status: "ready", updated_at: "2026-12-18T05:00:00.000Z" },
        d_local_term: { ...baseEntry, draft_status: "rejected", updated_at: "2026-12-18T01:00:00.000Z" },
        d_local_newer: { ...baseEntry, draft_status: "ready", updated_at: "2026-12-18T03:00:00.000Z" },
        d_latest_newer: { ...baseEntry, draft_status: "pending", updated_at: "2026-12-18T02:00:00.000Z" },
        d_same_changed: { ...baseEntry, chapter_name: "ch01-local-edit.md" },
        d_same_unchanged: baseEntry,
        d_invalid_ts: { ...baseEntry, updated_at: "not-a-date-b" },
      },
    })

    const merged = mergeConcurrentStatusUpdates(base, local, latest)
    expect(merged.updated_at).toBe("2026-12-18T02:00:00.000Z")
    expect(merged.external_draft_states?.d_local_only?.chapter_name).toBe("ch09.md")
    expect(merged.external_draft_states?.d_latest_term?.draft_status).toBe("accepted")
    expect(merged.external_draft_states?.d_local_term?.draft_status).toBe("rejected")
    expect(merged.external_draft_states?.d_local_newer?.draft_status).toBe("ready")
    expect(merged.external_draft_states?.d_latest_newer?.draft_status).toBe("ready")
    expect(merged.external_draft_states?.d_same_changed?.chapter_name).toBe("ch01-local-edit.md")
    expect(merged.external_draft_states?.d_same_unchanged?.chapter_name).toBe("ch01-latest.md")
    expect(merged.external_draft_states?.d_invalid_ts?.updated_at).toBe("not-a-date-b")

    // Empty object case returns undefined
    const emptyMerged = mergeConcurrentStatusUpdates(
      null,
      makeStatus({ external_draft_states: {}, external_draft_revisions: {} }),
      makeStatus({ external_draft_states: {}, external_draft_revisions: {} }),
    )
    expect(emptyMerged.external_draft_states).toEqual({})
    expect(emptyMerged.external_draft_revisions).toEqual({})
  })

  it("merges revisions, stage_metrics (>1024 cap), arc_settlements, pending_rewrites, chase_debt, and book_completed", () => {
    const manyMetrics = Array.from({ length: 1030 }, (_, idx) => ({
      stage: `s${idx}`,
      chapterId: `ch${idx}`,
      timestamp: `2026-12-18T00:${String(idx % 60).padStart(2, "0")}:00Z`,
      tokenCost: idx,
      inputTokens: idx * 2,
      outputTokens: idx,
      latencyMs: 100,
      partial: idx % 2 === 0,
    }))

    const base = makeStatus({
      pending_rewrites: [1, 2, 5],
    })
    const latest = makeStatus({
      updated_at: "2026-12-18T01:00:00.000Z",
      external_draft_revisions: {
        both: 2,
        onlyLatest: 4,
        invalidNeg: -1,
        invalidFloat: 1.5,
      },
      stage_metrics: [
        manyMetrics[0]!,
        { stage: "minimal" },
      ],
      arc_settlement_completed: {
        arc1: { arc_review: true, arc_summary: false, volume_summary: false, updated_at: "2026-12-18T05:00:00.000Z" },
        arc2: { arc_review: false, arc_summary: true, volume_summary: false },
      },
      pending_rewrites: [1, 2, 5, 7],
      chase_debt: {
        debts: [
          { id: "d1", status: "paid", chapter: 1, title: "Paid debt" } as never,
          { id: "d2", status: "written_off", chapter: 2, title: "Written off" } as never,
          { id: "d3", status: "open", chapter: 3, title: "Open debt" } as never,
        ],
        debt_events: [
          { debt_id: "d1", event_type: "pay", chapter: 1, amount: 1, note: "done" } as never,
          { debt_id: "d2", event_type: "create", chapter: 2, amount: 2 } as never,
        ],
        updated_at: "2026-12-18T04:00:00.000Z",
      },
      evidence_refs: ["ref-a"],
    })
    const local = makeStatus({
      updated_at: "2026-12-18T03:00:00.000Z",
      book_completed: true,
      external_draft_revisions: {
        both: 5,
        onlyLocal: 3,
        invalidNeg: -2,
      },
      stage_metrics: manyMetrics,
      arc_settlement_completed: {
        arc1: { arc_review: false, arc_summary: true, volume_summary: true, updated_at: "2026-12-18T02:00:00.000Z" },
        arc2: { arc_review: true, arc_summary: false, volume_summary: false, updated_at: "2026-12-18T03:00:00.000Z" },
        arc3: { arc_review: true, arc_summary: true, volume_summary: false },
      },
      pending_rewrites: [1, 5, 9],
      chase_debt: {
        debts: [
          { id: "d1", status: "open", chapter: 1, title: "Stale open" } as never,
          { id: "d2", status: "open", chapter: 2, title: "Stale open 2" } as never,
          { id: "d3", status: "paid", chapter: 3, title: "Paid locally" } as never,
          { id: "d4", status: "open", chapter: 4, title: "New local debt" } as never,
        ],
        debt_events: [
          { debt_id: "d1", event_type: "pay", chapter: 1, amount: 1, note: "done" } as never,
          { debt_id: "d4", event_type: "create", chapter: 4, amount: 3 } as never,
        ],
        updated_at: "2026-12-18T02:00:00.000Z",
      },
      evidence_refs: ["ref-b"],
    })

    const merged = mergeConcurrentStatusUpdates(base, local, latest)
    expect(merged.book_completed).toBe(true)
    expect(merged.external_draft_revisions).toEqual({
      both: 5,
      onlyLatest: 4,
      onlyLocal: 3,
    })
    expect(merged.stage_metrics?.length).toBe(1024)
    expect(merged.arc_settlement_completed?.arc1).toEqual({
      arc_review: true,
      arc_summary: true,
      volume_summary: true,
      updated_at: "2026-12-18T05:00:00.000Z",
    })
    expect(merged.arc_settlement_completed?.arc2?.updated_at).toBe("2026-12-18T03:00:00.000Z")
    expect(merged.arc_settlement_completed?.arc3?.arc_review).toBe(true)
    // 2 was removed by local relative to base, 9 was added by local, 7 preserved from latest
    expect(merged.pending_rewrites).toEqual([1, 5, 7, 9])
    expect(merged.chase_debt?.updated_at).toBe("2026-12-18T04:00:00.000Z")
    expect(merged.chase_debt?.debts.find((d) => d.id === "d1")?.status).toBe("paid")
    expect(merged.chase_debt?.debts.find((d) => d.id === "d2")?.status).toBe("written_off")
    expect(merged.chase_debt?.debts.find((d) => d.id === "d3")?.status).toBe("paid")
    expect(merged.chase_debt?.debts.find((d) => d.id === "d4")?.status).toBe("open")
    expect(merged.chase_debt?.debt_events).toHaveLength(3)
    expect(merged.evidence_refs).toEqual(["ref-a", "ref-b"])
  })

  it("handles one-sided chase_debt, arc_settlements without updated_at, and local newer chase_debt", () => {
    const debtLocal = {
      debts: [{ id: "dl", status: "open", chapter: 1, title: "L" } as never],
      debt_events: [],
      updated_at: "2026-12-18T06:00:00.000Z",
    }
    const debtLatest = {
      debts: [],
      debt_events: [],
      updated_at: "2026-12-18T01:00:00.000Z",
    }
    const onlyLocal = mergeConcurrentStatusUpdates(
      null,
      makeStatus({ chase_debt: debtLocal, arc_settlement_completed: {} }),
      makeStatus({ arc_settlement_completed: {} }),
    )
    expect(onlyLocal.chase_debt).toEqual(debtLocal)
    expect(onlyLocal.arc_settlement_completed).toEqual({})

    const onlyLatest = mergeConcurrentStatusUpdates(
      null,
      makeStatus(),
      makeStatus({ chase_debt: debtLatest }),
    )
    expect(onlyLatest.chase_debt).toEqual(debtLatest)

    const localNewerDebt = mergeConcurrentStatusUpdates(
      null,
      makeStatus({
        chase_debt: debtLocal,
        arc_settlement_completed: { a: { arc_review: true, arc_summary: false, volume_summary: false } },
      }),
      makeStatus({
        chase_debt: debtLatest,
        arc_settlement_completed: { a: { arc_review: false, arc_summary: true, volume_summary: false } },
      }),
    )
    expect(localNewerDebt.chase_debt?.updated_at).toBe("2026-12-18T06:00:00.000Z")
    expect(localNewerDebt.arc_settlement_completed?.a).toEqual({
      arc_review: true,
      arc_summary: true,
      volume_summary: false,
    })
  })

  it("performs 3-way top-level diff merge so unchanged local fields preserve concurrent latest updates", () => {
    const base = makeStatus({
      status: "running",
      active_step_index: 2,
      step_digest: "initial",
    })
    const latest = makeStatus({
      status: "paused",
      active_step_index: 5,
      step_digest: "updated-by-sibling",
    })
    // local only changed book_completed; status / active_step_index / step_digest match base
    const local = makeStatus({
      status: "running",
      active_step_index: 2,
      step_digest: "initial",
      book_completed: true,
    })

    const merged = mergeConcurrentStatusUpdates(base, local, latest)
    expect(merged.status).toBe("paused")
    expect(merged.active_step_index).toBe(5)
    expect(merged.step_digest).toBe("updated-by-sibling")
    expect(merged.book_completed).toBe(true)

    // local changed step_digest and deleted current_task while latest left them equal to base
    const sampleTask: NonNullable<NovelSessionStatus["current_task"]> = {
      task_id: "t-ch1",
      conversation_id: "conv-1",
      user_request: "write-ch1",
      checkpoint_stage: "started",
      status: "running",
    }
    const baseWithTask = makeStatus({
      updated_at: "2026-12-18T01:00:00.000Z",
      step_digest: "base-digest",
      current_task: sampleTask,
      active_step_index: 1,
    })
    const latestSameTask = makeStatus({
      updated_at: "2026-12-18T02:00:00.000Z",
      step_digest: "base-digest",
      current_task: sampleTask,
      active_step_index: 3,
    })
    const localEditAndDelete = makeStatus({
      updated_at: "2026-12-18T03:00:00.000Z",
      step_digest: "local-digest",
      current_task: undefined,
      active_step_index: 4,
    })
    const mergedEdit = mergeConcurrentStatusUpdates(baseWithTask, localEditAndDelete, latestSameTask)
    expect(mergedEdit.step_digest).toBe("local-digest")
    expect("current_task" in mergedEdit).toBe(false)
    // Both changed active_step_index and local is newer -> local wins
    expect(mergedEdit.active_step_index).toBe(4)

    // Both changed active_step_index and latest is newer -> latest wins
    const mergedLatestWins = mergeConcurrentStatusUpdates(
      baseWithTask,
      makeStatus({ updated_at: "2026-12-18T01:30:00.000Z", active_step_index: 9 }),
      latestSameTask,
    )
    expect(mergedLatestWins.active_step_index).toBe(3)

    // base=null: localNewer=true vs localNewer=false + one-sided collections + equal-ts without baseEntry
    const noBaseLocalOlder = mergeConcurrentStatusUpdates(
      null,
      makeStatus({
        updated_at: "2026-12-18T01:00:00.000Z",
        status: "running",
        external_draft_states: {
          d_eq: {
            draft_id: "d_eq",
            file_path: ".novel/drafts/d_eq.md",
            chapter_name: "ch-local.md",
            draft_status: "pending",
            decision_gates: {} as never,
            updated_at: "2026-12-18T01:00:00.000Z",
          },
        },
        external_draft_revisions: { invalid: -1 },
        stage_metrics: [{ stage: "s-local" }],
        pending_rewrites: [4],
      }),
      makeStatus({
        updated_at: "2026-12-18T02:00:00.000Z",
        status: "paused",
        external_draft_states: {
          d_eq: {
            draft_id: "d_eq",
            file_path: ".novel/drafts/d_eq.md",
            chapter_name: "ch-latest.md",
            draft_status: "pending",
            decision_gates: {} as never,
            updated_at: "2026-12-18T01:00:00.000Z",
          },
        },
      }),
    )
    expect(noBaseLocalOlder.status).toBe("paused")
    expect(noBaseLocalOlder.external_draft_states?.d_eq?.chapter_name).toBe("ch-latest.md")
    expect(noBaseLocalOlder.external_draft_revisions).toEqual({ invalid: -1 })
    expect(noBaseLocalOlder.stage_metrics).toEqual([{ stage: "s-local" }])
    expect(noBaseLocalOlder.pending_rewrites).toEqual([4])

    // latest-only external_draft_states & arc_settlements & stage_metrics & pending_rewrites
    const latestOnly = mergeConcurrentStatusUpdates(
      null,
      makeStatus({ updated_at: "2026-12-18T03:00:00.000Z" }),
      makeStatus({
        updated_at: "2026-12-18T02:00:00.000Z",
        external_draft_states: {
          d1: {
            draft_id: "d1",
            file_path: ".novel/drafts/d1.md",
            chapter_name: "ch1.md",
            draft_status: "pending",
            decision_gates: {} as never,
            updated_at: "2026-12-18T02:00:00.000Z",
          },
        },
        stage_metrics: [{ stage: "s-latest" }],
        arc_settlement_completed: { a1: { arc_review: true, arc_summary: false, volume_summary: false } },
        pending_rewrites: [2],
      }),
    )
    expect(latestOnly.external_draft_states?.d1?.chapter_name).toBe("ch1.md")
    expect(latestOnly.stage_metrics).toEqual([{ stage: "s-latest" }])
    expect(latestOnly.arc_settlement_completed?.a1?.arc_review).toBe(true)
    expect(latestOnly.pending_rewrites).toEqual([2])
  })

  it("#186 P1-6: 3-way CAS merge respects archive deletions and revision resets/clears without resurrecting stale entries", () => {
    const makeEntry = (id: string, status: "pending" | "ready" | "accepted", updatedAt: string) => ({
      draft_id: id,
      file_path: `.qm-drafts/${id}.md`,
      chapter_name: `${id}.md`,
      draft_status: status,
      decision_gates: {} as never,
      updated_at: updatedAt,
    })

    // 1. local 归档/裁剪 d_archived，latest 未动 d_archived 但新增 d_sibling -> d_archived 不复活，d_sibling 保留
    const dArchivedBase = makeEntry("d_archived", "accepted", "2026-12-18T01:00:00.000Z")
    const dReaddedBase = makeEntry("d_readded", "pending", "2026-12-18T01:00:00.000Z")
    const dKeepBase = makeEntry("d_keep", "ready", "2026-12-18T01:00:00.000Z")
    const dLatestDeletedBase = makeEntry("d_latest_deleted", "accepted", "2026-12-18T01:00:00.000Z")
    const base = makeStatus({
      updated_at: "2026-12-18T01:00:00.000Z",
      external_draft_states: {
        d_archived: dArchivedBase,
        d_readded: dReaddedBase,
        d_keep: dKeepBase,
        d_latest_deleted: dLatestDeletedBase,
      },
      external_draft_revisions: {
        "ch:1": 3,
        "ch:2": 4,
        "ch:3": 2,
        "ch:4": 5,
      },
      external_draft_review_history: {
        "ch:1": [{ round: 1, p0Passed: true, updatedAt: "2026-12-18T01:00:00.000Z" }],
        "ch:2": [{ round: 1, p0Passed: true, updatedAt: "2026-12-18T01:00:00.000Z" }],
      },
    })

    const local = makeStatus({
      updated_at: "2026-12-18T02:00:00.000Z",
      external_draft_states: {
        // 移除 d_archived 与 d_readded；仍带未改动的 d_latest_deleted
        d_keep: dKeepBase,
        d_latest_deleted: dLatestDeletedBase,
      },
      external_draft_revisions: {
        // 清空 ch:1，重置 ch:2 -> 0，未改动 ch:3 / ch:4
        "ch:2": 0,
        "ch:3": 2,
        "ch:4": 5,
      },
      external_draft_review_history: {
        // 裁剪 ch:1 历史，保留 ch:2
        "ch:2": [{ round: 1, p0Passed: true, updatedAt: "2026-12-18T01:00:00.000Z" }],
      },
    })

    const latest = makeStatus({
      updated_at: "2026-12-18T02:30:00.000Z",
      external_draft_states: {
        d_archived: dArchivedBase,
        // latest 显式更新了 d_readded -> 必须保留 latest 的新状态
        d_readded: makeEntry("d_readded", "ready", "2026-12-18T02:20:00.000Z"),
        d_keep: dKeepBase,
        // latest 删除了 d_latest_deleted 并新增 d_sibling
        d_sibling: makeEntry("d_sibling", "pending", "2026-12-18T02:30:00.000Z"),
      },
      external_draft_revisions: {
        "ch:1": 3, // 未改动 -> 应随 local 清空
        "ch:2": 4, // 未改动 -> 应采纳 local 重置的 0
        "ch:3": 2, // 两侧未改
        // latest 删除了 ch:4，且新增 ch:5
        "ch:5": 1,
      },
      external_draft_review_history: {
        "ch:1": [{ round: 1, p0Passed: true, updatedAt: "2026-12-18T01:00:00.000Z" }],
        "ch:2": [{ round: 1, p0Passed: true, updatedAt: "2026-12-18T01:00:00.000Z" }],
      },
    })

    const merged = mergeConcurrentStatusUpdates(base, local, latest)
    expect(Object.keys(merged.external_draft_states ?? {}).sort()).toEqual([
      "d_keep",
      "d_readded",
      "d_sibling",
    ])
    expect(merged.external_draft_states?.d_readded?.draft_status).toBe("ready")
    expect(merged.external_draft_revisions).toEqual({
      "ch:2": 0,
      "ch:3": 2,
      "ch:5": 1,
    })
    expect(Object.keys(merged.external_draft_review_history ?? {})).toEqual(["ch:2"])

    // 2. 全部清空时（local = {} 或 undefined）不得从 mergedBase 复活最后一个草稿或修订计数
    const singleBase = makeStatus({
      updated_at: "2026-12-18T01:00:00.000Z",
      external_draft_states: { d_only: dArchivedBase },
      external_draft_revisions: { "ch:1": 3 },
      external_draft_review_history: {
        "ch:1": [{ round: 1, p0Passed: true, updatedAt: "2026-12-18T01:00:00.000Z" }],
      },
    })
    const clearedToEmpty = mergeConcurrentStatusUpdates(
      singleBase,
      makeStatus({
        updated_at: "2026-12-18T02:00:00.000Z",
        external_draft_states: {},
        external_draft_revisions: {},
        external_draft_review_history: {},
      }),
      singleBase,
    )
    expect(clearedToEmpty.external_draft_states).toEqual({})
    expect(clearedToEmpty.external_draft_revisions).toEqual({})
    expect(clearedToEmpty.external_draft_review_history).toEqual({})

    const clearedToUndefined = mergeConcurrentStatusUpdates(
      singleBase,
      makeStatus({
        updated_at: "2026-12-18T02:00:00.000Z",
      }),
      singleBase,
    )
    expect(clearedToUndefined.external_draft_states).toBeUndefined()
    expect(clearedToUndefined.external_draft_revisions).toBeUndefined()
    expect(clearedToUndefined.external_draft_review_history).toBeUndefined()

    // 3. local 清空 ch:1 但 latest 并发递增 ch:1 (3 -> 4) -> 保留 latest 的新写入 4
    const concurrentBumpAfterClear = mergeConcurrentStatusUpdates(
      singleBase,
      makeStatus({ updated_at: "2026-12-18T02:00:00.000Z", external_draft_revisions: {} }),
      makeStatus({ updated_at: "2026-12-18T02:10:00.000Z", external_draft_revisions: { "ch:1": 4 } }),
    )
    expect(concurrentBumpAfterClear.external_draft_revisions).toEqual({ "ch:1": 4 })
  })

  it("runWithCasConflictRetry retries CAS conflicts, rethrows non-CAS errors immediately, and throws exhausted after MAX_STATUS_CAS_RETRIES", async () => {
    vi.useFakeTimers()
    try {
      // 1. Immediate success
      const ok = await runWithCasConflictRetry(
        "/proj/.novel/status.json",
        "save",
        async () => "saved",
        (e) => String(e),
      )
      expect(ok).toBe("saved")

      // 2. Retries CAS conflict twice then succeeds
      let tries = 0
      const retryPromise = runWithCasConflictRetry(
        "/proj/.novel/status.json",
        "update",
        async () => {
          tries += 1
          if (tries <= 2) throw new Error("expected bytes mismatch")
          return "recovered"
        },
        (e) => String(e),
      )
      await vi.runAllTimersAsync()
      await expect(retryPromise).resolves.toBe("recovered")
      expect(tries).toBe(3)

      // 3. Non-CAS error rethrows immediately without retry
      let nonCasTries = 0
      await expect(
        runWithCasConflictRetry(
          "/proj/.novel/status.json",
          "write",
          async () => {
            nonCasTries += 1
            throw new Error("EACCES permission denied")
          },
          (e) => String(e),
        ),
      ).rejects.toThrow("EACCES permission denied")
      expect(nonCasTries).toBe(1)

      // 4. Exhausting MAX_STATUS_CAS_RETRIES throws STATUS_CAS_CONFLICT_EXHAUSTED
      let exhaustTries = 0
      const exhaustPromise = runWithCasConflictRetry(
        "/proj/.novel/status.json",
        "patch",
        async () => {
          exhaustTries += 1
          throw new Error("STATUS_CAS_CONFLICT: concurrent writer")
        },
        (e) => `fmt:${(e as Error).message}`,
      )
      const exhaustAssertion = expect(exhaustPromise).rejects.toThrow(
        /STATUS_CAS_CONFLICT_EXHAUSTED:.*patch.*fmt:STATUS_CAS_CONFLICT/,
      )
      await vi.runAllTimersAsync()
      await exhaustAssertion
      expect(exhaustTries).toBe(MAX_STATUS_CAS_RETRIES + 1)
    } finally {
      vi.useRealTimers()
    }
  })
})
