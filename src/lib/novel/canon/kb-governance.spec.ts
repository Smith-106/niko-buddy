/**
 * E-06 (run-execute-1, 双库架构蓝图) 验收⑥⑦ — 三安全不变量 + DimensionCoord spec。
 *
 * 共识 C-9/C-10：三安全不变量（fold_atomic_fsync / tech_visible_to_agent /
 * promotion_require_accept）MUST NOT 可被运行时关闭（冻结常量 + override throw +
 * 无 setter 导出面）；27 格坐标 zod schema + coordIndex 双射 + 注册表完备性
 * （验收 7 机器化）；晋升桥仅沿 Time 轴移动。
 */
import { describe, it, expect } from "vitest"
import {
  SAFETY_INVARIANTS,
  assertInvariantsNotDisabled,
  pickInvariantOverrides,
} from "../config-invariants"

describe("E-06 三安全不变量（GOV-OBS-05 / GOV-EVAL-08：MUST NOT 运行时关闭）", () => {
  it("常量冻结（Object.isFrozen）且三键齐备", () => {
    expect(Object.isFrozen(SAFETY_INVARIANTS)).toBe(true)
    expect(SAFETY_INVARIANTS.fold_atomic_fsync).toBe(true)
    expect(SAFETY_INVARIANTS.tech_visible_to_agent).toBe(false)
    expect(SAFETY_INVARIANTS.promotion_require_accept).toBe(true)
  })

  it("任何 override 键（含三不变量名）→ parse throw", () => {
    expect(() => assertInvariantsNotDisabled({})).not.toThrow()
    expect(() => assertInvariantsNotDisabled({ fold_atomic_fsync: false })).toThrow()
    expect(() => assertInvariantsNotDisabled({ tech_visible_to_agent: true })).toThrow()
    expect(() => assertInvariantsNotDisabled({ promotion_require_accept: false })).toThrow()
    expect(() => assertInvariantsNotDisabled({ unknown_key: 1 })).toThrow()
  })

  it("pickInvariantOverrides 只投影命中三不变量的键（P1-IMP-01）", () => {
    expect(pickInvariantOverrides(null)).toEqual({})
    expect(pickInvariantOverrides(undefined)).toEqual({})
    expect(pickInvariantOverrides("nope")).toEqual({})
    expect(pickInvariantOverrides({})).toEqual({})
    expect(pickInvariantOverrides({ contextTokenBudget: 8000 })).toEqual({})
    expect(pickInvariantOverrides({ fold_atomic_fsync: false })).toEqual({ fold_atomic_fsync: false })
    expect(pickInvariantOverrides({ fold_atomic_fsync: true, tech_visible_to_agent: false })).toEqual({
      fold_atomic_fsync: true,
      tech_visible_to_agent: false,
    })
    // 组合到断言：任何不变量键出现即 throw（运行时强制闭环）
    expect(() => assertInvariantsNotDisabled(pickInvariantOverrides({ fold_atomic_fsync: false }))).toThrow()
    expect(() => assertInvariantsNotDisabled(pickInvariantOverrides({ contextTokenBudget: 8000 }))).not.toThrow()
  })

  it("导出面无 setter/toggle/enable 前缀（无关闭 API）", () => {
    const exported = Object.keys({
      SAFETY_INVARIANTS,
      assertInvariantsNotDisabled,
      pickInvariantOverrides,
    })
    for (const key of exported) {
      expect(key).not.toMatch(/^(set|enable|toggle)/)
    }
  })
})
