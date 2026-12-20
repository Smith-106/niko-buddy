import { describe, expect, it } from "vitest"
import { evaluateSpdxExpression } from "./audit-licenses.mjs"

describe("audit-licenses evaluateSpdxExpression (D6.4 GPL-3.0-only compatibility)", () => {
  it("allows permissive and GPL-3.0-compatible single SPDX licenses", () => {
    expect(evaluateSpdxExpression("MIT")).toEqual({
      allowed: true,
      elected: "MIT",
      electedIsCopyleft: false,
      isExplicitlyIncompatible: false,
    })
    expect(evaluateSpdxExpression("Apache-2.0 WITH LLVM-exception").allowed).toBe(true)
    const gpl3 = evaluateSpdxExpression("GPL-3.0-only")
    expect(gpl3.allowed).toBe(true)
    expect(gpl3.electedIsCopyleft).toBe(true)
    const mpl2 = evaluateSpdxExpression("MPL-2.0")
    expect(mpl2.allowed).toBe(true)
    expect(mpl2.electedIsCopyleft).toBe(true)
  })

  it("prefers permissive branch over copyleft in OR and slash dual-license expressions", () => {
    const dual = evaluateSpdxExpression("(GPL-3.0-only OR MIT)")
    expect(dual.allowed).toBe(true)
    expect(dual.elected).toBe("MIT")
    expect(dual.electedIsCopyleft).toBe(false)

    const eplOrMit = evaluateSpdxExpression("EPL-2.0 OR Apache-2.0")
    expect(eplOrMit.allowed).toBe(true)
    expect(eplOrMit.elected).toBe("Apache-2.0")

    const slash = evaluateSpdxExpression("Apache-2.0 / MIT")
    expect(slash.allowed).toBe(true)
    expect(slash.elected).toBe("Apache-2.0")
  })

  it("requires every branch in AND expressions to be GPL-3.0-compatible", () => {
    const okAnd = evaluateSpdxExpression("(MIT AND BSD-3-Clause)")
    expect(okAnd.allowed).toBe(true)
    expect(okAnd.elected).toBe("MIT AND BSD-3-Clause")

    const badAnd = evaluateSpdxExpression("MIT AND AGPL-3.0-only")
    expect(badAnd.allowed).toBe(false)
    expect(badAnd.isExplicitlyIncompatible).toBe(true)
  })

  it("rejects GPL-3.0-incompatible copyleft, proprietary, and missing licenses (fail-closed)", () => {
    for (const bad of ["AGPL-3.0-only", "GPL-2.0-only", "EPL-2.0", "SSPL-1.0", "CDDL-1.0"]) {
      const res = evaluateSpdxExpression(bad)
      expect(res.allowed, bad).toBe(false)
      expect(res.isExplicitlyIncompatible, bad).toBe(true)
    }
    expect(evaluateSpdxExpression("").allowed).toBe(false)
    expect(evaluateSpdxExpression(null).allowed).toBe(false)
    expect(evaluateSpdxExpression("UNLICENSED").allowed).toBe(false)
  })
})
