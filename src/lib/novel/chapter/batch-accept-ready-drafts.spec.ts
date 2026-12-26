// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import {
  acceptAllReadyDraftsSequentially,
  selectOrderedReadyDrafts,
} from "./batch-accept-ready-drafts"

function makeDraft(overrides: Partial<ChapterDraft>): ChapterDraft {
  return {
    id: "d-1",
    chapterName: "第1章",
    content: "正文",
    status: "draft",
    createdAt: 100,
    adoptionGate: { status: "passed", updatedAt: 100, summary: "ok" } as never,
    ...overrides,
  } as ChapterDraft
}

describe("batch-accept-ready-drafts", () => {
  it("selects latest ready draft per chapter sorted by chapter number", () => {
    const drafts: ChapterDraft[] = [
      makeDraft({ id: "ch3-old", chapterName: "第3章 终局", createdAt: 100 }),
      makeDraft({ id: "ch1-new", chapterName: "第1章 起步", createdAt: 200 }),
      makeDraft({ id: "ch1-old", chapterName: "第1章 起步", createdAt: 100 }),
      makeDraft({ id: "ch2-partial", chapterName: "第2章 过渡", partial: true }),
      makeDraft({ id: "ch2-blocked", chapterName: "第2章 阻断", adoptionGate: { status: "blocked" } as never }),
      makeDraft({ id: "ch3-new", chapterName: "第3章 终局", createdAt: 300, revisionRound: 1 }),
      makeDraft({ id: "ch3-rev2", chapterName: "第3章 终局", createdAt: 300, revisionRound: 2 }),
      makeDraft({ id: "ch3-rev1-late", chapterName: "第3章 终局", createdAt: 300, revisionRound: 1 }),
      makeDraft({ id: "ch4-saved", chapterName: "第4章 已存", status: "saved" }),
      makeDraft({ id: "ch5-manual", chapterName: "第5章 手动", adoptionGate: undefined, sourceConversationId: "manual" }),
      makeDraft({ id: "ch6-nogate", chapterName: "第6章 无门控", adoptionGate: undefined, sourceConversationId: "ai-conv" }),
      makeDraft({ id: "ch7-norev-a", chapterName: "第7章", createdAt: 400 }),
      makeDraft({ id: "ch7-norev-b", chapterName: "第7章", createdAt: 400 }),
      makeDraft({ id: "ex-late", chapterName: "番外二", createdAt: 600 }),
      makeDraft({ id: "ex-early", chapterName: "番外一", createdAt: 500 }),
    ]
    const ordered = selectOrderedReadyDrafts(drafts)
    expect(ordered.map((d) => d.id)).toEqual([
      "ch1-new",
      "ch3-rev2",
      "ch5-manual",
      "ch7-norev-a",
      "ex-early",
      "ex-late",
    ])
  })

  it("executes sequentially in chapter order and stops early on error", async () => {
    const drafts = [
      makeDraft({ id: "d-2", chapterName: "第2章" }),
      makeDraft({ id: "d-1", chapterName: "第1章" }),
      makeDraft({ id: "d-3", chapterName: "第3章" }),
    ]
    const calls: string[] = []
    const events: string[] = []

    const summary = await acceptAllReadyDraftsSequentially({
      drafts,
      stopOnError: true,
      onProgress: (ev) => events.push(`${ev.index}/${ev.total}:${ev.draftId}:${ev.status}`),
      acceptOne: async (draft) => {
        calls.push(draft.id)
        if (draft.id === "d-2") throw new Error("boom on ch2")
        return { formalChapterPath: `/wiki/chapters/${draft.id}.md`, stagedSnapshotCommitted: false }
      },
    })

    expect(calls).toEqual(["d-1", "d-2"])
    expect(summary.total).toBe(3)
    expect(summary.succeeded).toBe(1)
    expect(summary.failed).toBe(1)
    expect(summary.stoppedEarly).toBe(true)
    expect(events).toEqual([
      "1/3:d-1:starting",
      "1/3:d-1:succeeded",
      "2/3:d-2:starting",
      "2/3:d-2:failed",
    ])

    // 覆盖无章号草稿排序、stopOnError=false 与非 Error 异常分支
    const contSummary = await acceptAllReadyDraftsSequentially({
      drafts: [
        makeDraft({ id: "no-num", chapterName: "番外" }),
        makeDraft({ id: "ch1", chapterName: "第1章" }),
      ],
      stopOnError: false,
      acceptOne: async (draft) => {
        if (draft.id === "ch1") throw "string err"
        return { formalChapterPath: "/w/ex.md", stagedSnapshotCommitted: true }
      },
    })
    expect(contSummary.succeeded).toBe(1)
    expect(contSummary.failed).toBe(1)
    expect(contSummary.stoppedEarly).toBe(false)
    expect(contSummary.items.find((i) => i.draftId === "no-num")?.stagedSnapshotCommitted).toBe(true)

    const defaultStopSummary = await acceptAllReadyDraftsSequentially({
      drafts: [makeDraft({ id: "only-one", chapterName: "第1章" })],
      acceptOne: async () => {
        throw new Error("last item fail")
      },
    })
    expect(defaultStopSummary.failed).toBe(1)
    expect(defaultStopSummary.stoppedEarly).toBe(false)
  })
})
