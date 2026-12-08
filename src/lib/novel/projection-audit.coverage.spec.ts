// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  buildMultiWayProjectionAudit,
  embedEvidenceSpanInCanonPayload,
  locateEvidenceSpan,
  matchesEvidenceSpanQuery,
  normalizeEvidenceSpan,
  sanitizeRawEvidenceSpan,
  type EvidenceSpan,
} from "./projection-audit"

describe("projection-audit coverage branches", () => {
  it("buildMultiWayProjectionAudit 覆盖 legacy/canon/lancedb 缺省 error 与缺省 digests 回退", () => {
    const audit = buildMultiWayProjectionAudit({
      projectPath: "E:\\Novel\\proj",
      timestamp: 1700000000,
      outcomes: [
        {
          digest: "d-1",
          legacy: { ok: false },
          canon: { ok: false },
        },
      ],
      lancedb: { ok: false },
    })

    expect(audit.consistent).toBe(false)
    expect(audit.backends.markdown.errors).toEqual(["d-1: unknown"])
    expect(audit.backends.sqlite_canon.errors).toEqual(["d-1: unknown"])
    expect(audit.backends.lancedb.errors).toEqual(["lancedb projection failed"])
    const lancePlan = audit.retryPlan.find((p) => p.backend === "lancedb")
    expect(lancePlan?.digests).toEqual([])
    expect(audit.failedBackends).toEqual(["markdown", "sqlite_canon", "lancedb"])
  })

  it("normalizeEvidenceSpan 与 sanitizeRawEvidenceSpan 覆盖非对象、数组、null 与非法对象", () => {
    expect(normalizeEvidenceSpan(null)).toBeNull()
    expect(normalizeEvidenceSpan("bad")).toBeNull()
    expect(normalizeEvidenceSpan([1, 2, 3])).toBeNull()

    expect(sanitizeRawEvidenceSpan(null)).toBeNull()
    expect(sanitizeRawEvidenceSpan(undefined)).toBeUndefined()
    expect(sanitizeRawEvidenceSpan({ chapterNumber: 0 })).toBeUndefined()
  })

  it("locateEvidenceSpan 覆盖无效入参、分句命中、文首命中与换行后首字命中", () => {
    expect(locateEvidenceSpan("", "片段", 1)).toBeNull()
    expect(locateEvidenceSpan("正文内容", "   ", 1)).toBeNull()
    expect(locateEvidenceSpan("正文内容", "正文", 0)).toBeNull()
    expect(locateEvidenceSpan("正文内容", "正文", 1.5)).toBeNull()

    // 文首命中：prefix.length === 0
    const headSpan = locateEvidenceSpan("雨夜重逢在老桥。", "雨夜重逢", 1)
    expect(headSpan).toEqual({
      chapterNumber: 1,
      paragraphIndex: 1,
      charStart: 0,
      charEnd: 4,
      quote: "雨夜重逢",
    })

    // 换行后命中：prefix.endsWith("\n") + 分句回退命中
    const para2Span = locateEvidenceSpan("第一段铺垫。\n\n玄铁剑寒光闪烁。", "未出现前缀：玄铁剑寒光", 3)
    expect(para2Span).toEqual({
      chapterNumber: 3,
      paragraphIndex: 2,
      charStart: 8,
      charEnd: 13,
      quote: "玄铁剑寒光",
    })
  })

  it("matchesEvidenceSpanQuery 覆盖空 span、paragraphIndex 与 charStart/charEnd 边界过滤", () => {
    const span: EvidenceSpan = {
      chapterNumber: 2,
      paragraphIndex: 3,
      charStart: 10,
      charEnd: 20,
    }
    expect(matchesEvidenceSpanQuery(null, {})).toBe(false)
    expect(matchesEvidenceSpanQuery(undefined, {})).toBe(false)
    expect(matchesEvidenceSpanQuery(span, { paragraphIndex: 4 })).toBe(false)
    expect(matchesEvidenceSpanQuery(span, { charStart: 20 })).toBe(false)
    expect(matchesEvidenceSpanQuery(span, { charEnd: 10 })).toBe(false)
    expect(matchesEvidenceSpanQuery(span, { paragraphIndex: 3, charStart: 15, charEnd: 18 })).toBe(true)
  })

  it("embedEvidenceSpanInCanonPayload 覆盖非对象、未知 kind、非数组 new_edges 与非对象 edge 元素", () => {
    const span: EvidenceSpan = {
      chapterNumber: 4,
      paragraphIndex: 1,
      charStart: 0,
      charEnd: 6,
      quote: "林澈拔剑",
    }

    expect(embedEvidenceSpanInCanonPayload(null, span)).toBeNull()
    const epEmbedded = embedEvidenceSpanInCanonPayload(
      { kind: "episode", episode: { id: "ep-1" } },
      span,
    )
    expect(epEmbedded.episode).toEqual({
      id: "ep-1",
      evidence_span: {
        chapter_number: 4,
        paragraph_index: 1,
        char_start: 0,
        char_end: 6,
        quote: "林澈拔剑",
      },
    })
    const epNull = { kind: "episode", episode: null }
    expect(embedEvidenceSpanInCanonPayload(epNull, span)).toBe(epNull)
    const epPrimitive = { kind: "episode", episode: "bad" }
    expect(embedEvidenceSpanInCanonPayload(epPrimitive, span)).toBe(epPrimitive)
    expect(locateEvidenceSpan("雨夜客栈孤灯摇曳。", "完全不存在的句子，另一句也不存在", 4)).toBeNull()

    const other = { kind: "entities", entities: [] }
    expect(embedEvidenceSpanInCanonPayload(other, span)).toBe(other)

    const noEdges = { kind: "supersede", request: { cap_chapter: 4 } }
    expect(embedEvidenceSpanInCanonPayload(noEdges, span)).toBe(noEdges)

    const mixed = embedEvidenceSpanInCanonPayload(
      {
        kind: "supersede",
        request: {
          new_edges: [null, "raw-edge", { id: "e1" }],
        },
      },
      span,
    )
    expect(mixed.request.new_edges[0]).toBeNull()
    expect(mixed.request.new_edges[1]).toBe("raw-edge")
    expect(mixed.request.new_edges[2]).toEqual({
      id: "e1",
      evidence_span: {
        chapter_number: 4,
        paragraph_index: 1,
        char_start: 0,
        char_end: 6,
        quote: "林澈拔剑",
      },
    })
  })
})
