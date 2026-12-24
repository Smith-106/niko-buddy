// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { NovelSessionStatus } from "../novel-session-status"
import {
  MAX_STATUS_CAS_RETRIES,
  computeStatusCasRetryDelayMs,
  isStatusCasConflictError,
  mergeConcurrentStatusUpdates,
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
  })
})
