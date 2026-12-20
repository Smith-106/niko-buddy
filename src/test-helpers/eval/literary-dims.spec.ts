/**
 * literary-dims.spec.ts — T22 文学提升维（eval 辅助模块）单测
 *
 * 承接自 `src/lib/novel/review/audit-taxonomy.spec.ts`：
 *   - 文学提升维独立性与完整性
 *   - 37 维审计注册表与文学维命名空间/中文标签无重叠断言
 *   - ADR-19 纯数据常量与 snake_case ID 不变式
 *
 * @license MIT © Niko Buddy
 */

import { describe, expect, it } from "vitest"
import {
  ALL_AUDIT_DIMENSION_IDS,
  AUDIT_TAXONOMY,
  type AuditDimensionId,
} from "@/lib/novel/review/audit-taxonomy"
import {
  ALL_LITERARY_DIM_IDS,
  LITERARY_DIMS,
  type LiteraryDimId,
} from "./literary-dims"

// ============================================================================
// 1. 文学提升维 (LITERARY_DIMS)
// ============================================================================

describe("文学提升维 LITERARY_DIMS", () => {
  it("文学维 ≥ 4 个", () => {
    expect(ALL_LITERARY_DIM_IDS.length).toBeGreaterThanOrEqual(4)
  })

  it("包含必须的 4 维: payoff_closure/arc_consistency/hook_strength/significant_detail", () => {
    expect(ALL_LITERARY_DIM_IDS).toContain("payoff_closure")
    expect(ALL_LITERARY_DIM_IDS).toContain("arc_consistency")
    expect(ALL_LITERARY_DIM_IDS).toContain("hook_strength")
    expect(ALL_LITERARY_DIM_IDS).toContain("significant_detail")
  })

  it("每维都有非空 label/description/checks", () => {
    for (const [id, dim] of Object.entries(LITERARY_DIMS)) {
      expect(dim.id).toBe(id)
      expect(dim.label).toBeTruthy()
      expect(dim.description).toBeTruthy()
      expect(dim.checks.length).toBeGreaterThanOrEqual(1)
    }
  })

  it("ALL_LITERARY_DIM_IDS 与 Object.keys(LITERARY_DIMS) 一致", () => {
    expect(ALL_LITERARY_DIM_IDS).toEqual(Object.keys(LITERARY_DIMS))
  })
})

// ============================================================================
// 2. 37 维与文学维无重叠 (命名空间 + 语义)
// ============================================================================

describe("37 维与文学维无重叠", () => {
  it("ID 命名空间完全互斥 (无相同字符串 ID)", () => {
    const auditIds = new Set(ALL_AUDIT_DIMENSION_IDS)
    for (const litId of ALL_LITERARY_DIM_IDS) {
      expect(auditIds.has(litId as unknown as AuditDimensionId)).toBe(false)
    }
  })

  it("标签无重叠 (中文标签不重复)", () => {
    const auditLabels = new Set(
      Object.values(AUDIT_TAXONOMY).map((d) => d.label),
    )
    for (const lit of Object.values(LITERARY_DIMS)) {
      expect(auditLabels.has(lit.label)).toBe(false)
    }
  })
})

// ============================================================================
// 3. ADR-19 纯数据守卫与格式不变式
// ============================================================================

describe("文学维纯数据与格式不变式", () => {
  it("LITERARY_DIMS 导出为纯数据对象", () => {
    for (const id of ALL_LITERARY_DIM_IDS) {
      const dim = LITERARY_DIMS[id as LiteraryDimId]
      expect(typeof dim.id).toBe("string")
      expect(typeof dim.label).toBe("string")
      expect(typeof dim.description).toBe("string")
      expect(Array.isArray(dim.checks)).toBe(true)
    }
  })

  it("文学维 ID 均为合法 LiteraryDimId 格式 (snake_case)", () => {
    const snakeCase = /^[a-z][a-z0-9_]*$/
    for (const id of ALL_LITERARY_DIM_IDS) {
      expect(id).toMatch(snakeCase)
    }
  })
})
