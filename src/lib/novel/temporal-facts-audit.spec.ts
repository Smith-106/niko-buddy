import { describe, expect, it } from "vitest"
import { auditTemporalFactsStatus, temporalEmptySoftGapRef } from "./temporal-facts-audit"

describe("temporal-facts-audit", () => {
  it("disabled → no gap", () => {
    const s = auditTemporalFactsStatus({ enabled: false, chapterNumber: 4, facts: [] })
    expect(s.level).toBe("disabled")
    expect(s.shouldRecordGap).toBe(false)
  })

  it("ch1 empty → skip", () => {
    const s = auditTemporalFactsStatus({ enabled: true, chapterNumber: 1, facts: [] })
    expect(s.level).toBe("skipped_ch1")
    expect(s.shouldRecordGap).toBe(false)
  })

  it("mid-chapter empty → empty_soft gap", () => {
    const s = auditTemporalFactsStatus({ enabled: true, chapterNumber: 4, facts: [] })
    expect(s.level).toBe("empty_soft")
    expect(s.shouldRecordGap).toBe(true)
    expect(s.productHardGate).toBe(false)
  })

  it("non-empty → ok", () => {
    const s = auditTemporalFactsStatus({
      enabled: true,
      chapterNumber: 4,
      facts: [{ id: "f1" } as never],
    })
    expect(s.level).toBe("ok")
    expect(s.shouldRecordGap).toBe(false)
    expect(s.factCount).toBe(1)
  })

  it("gap ref is stable", () => {
    expect(temporalEmptySoftGapRef(4)).toContain("ch4")
  })

  it("non-finite chapterNumber falls back to 0 (?? 0 分支)", () => {
    const s = auditTemporalFactsStatus({ enabled: true, chapterNumber: Number.NaN, facts: [] })
    expect(s.chapterNumber).toBe(0)
  })

  it("nullish facts fall back to factCount 0", () => {
    const s = auditTemporalFactsStatus({ enabled: true, chapterNumber: 4, facts: null })
    expect(s.factCount).toBe(0)
    const s2 = auditTemporalFactsStatus({ enabled: true, chapterNumber: 4, facts: undefined })
    expect(s2.factCount).toBe(0)
  })

  it("formatTemporalAuditLine is one soft line", async () => {
    const { formatTemporalAuditLine } = await import("./temporal-facts-audit")
    const s = auditTemporalFactsStatus({ enabled: true, chapterNumber: 4, facts: [] })
    const line = formatTemporalAuditLine(s)
    expect(line).toContain("temporal-audit")
    expect(line).toContain("productHardGate=false")
  })

  it("MOD-10 生产消费桥归并高频事实观测并完成序号双射", () => {
    const s = auditTemporalFactsStatus({
      enabled: true,
      chapterNumber: 5,
      facts: [
        { id: "f-a", subject: "林渊", predicate: "持有", object: "赤铜虎符", validFrom: 2, source: "s2" },
        { id: "f-b", subject: "林渊", predicate: "持有", object: "赤铜虎符", validFrom: 4, source: "s4" },
      ],
    })
    expect(s.level).toBe("ok")
    expect(s.consolidatedObservationCount).toBe(1)
    expect(s.indexedEdgeCount).toBe(2)
  })
})

