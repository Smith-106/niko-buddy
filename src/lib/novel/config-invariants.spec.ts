import { describe, expect, it } from "vitest"
import { clipText } from "./kernel/clip-text"
import {
  SAFETY_INVARIANTS,
  assertInvariantsNotDisabled,
  isDraftChapterFile,
  isFinalChapter,
  pickInvariantOverrides,
  sanitizeJournalTtlMs,
} from "./config-invariants"

describe("config-invariants & clip-text", () => {
  it("assertInvariantsNotDisabled rejects non-objects, arrays, and any keys", () => {
    expect(() => assertInvariantsNotDisabled({})).not.toThrow()
    expect(() => assertInvariantsNotDisabled(null)).toThrow(/Expected object, received null/)
    expect(() => assertInvariantsNotDisabled([])).toThrow(/Expected object, received array/)
    expect(() => assertInvariantsNotDisabled("bad")).toThrow(/Expected object, received string/)
    expect(() => assertInvariantsNotDisabled({ fold_atomic_fsync: false })).toThrow(
      /Unrecognized key\(s\) in object: 'fold_atomic_fsync'/,
    )
    expect(Object.isFrozen(SAFETY_INVARIANTS)).toBe(true)
  })

  it("pickInvariantOverrides only projects safety invariant keys", () => {
    expect(pickInvariantOverrides(null)).toEqual({})
    expect(pickInvariantOverrides("str")).toEqual({})
    expect(pickInvariantOverrides({ unrelated: 1 })).toEqual({})
    expect(
      pickInvariantOverrides({
        fold_atomic_fsync: false,
        tech_visible_to_agent: true,
        unrelated: 2,
      }),
    ).toEqual({
      fold_atomic_fsync: false,
      tech_visible_to_agent: true,
    })
  })

  it("sanitizeJournalTtlMs accepts only finite positive numbers", () => {
    expect(sanitizeJournalTtlMs(60_000)).toBe(60_000)
    expect(sanitizeJournalTtlMs(0)).toBeUndefined()
    expect(sanitizeJournalTtlMs(-10)).toBeUndefined()
    expect(sanitizeJournalTtlMs(Number.NaN)).toBeUndefined()
    expect(sanitizeJournalTtlMs(Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(sanitizeJournalTtlMs("60000")).toBeUndefined()
  })

  it("isDraftChapterFile and isFinalChapter match chapter helpers", () => {
    expect(isDraftChapterFile("ch01-去AI味稿.md")).toBe(true)
    expect(isDraftChapterFile("ch01-去ai味稿.md")).toBe(true)
    expect(isDraftChapterFile("ch01.draft.md")).toBe(true)
    expect(isDraftChapterFile("ch01.TMP")).toBe(true)
    expect(isDraftChapterFile("ch01.md")).toBe(false)

    expect(isFinalChapter({ chapter_status: "final" })).toBe(true)
    expect(isFinalChapter({ chapter_status: "draft" })).toBe(false)
    expect(isFinalChapter({})).toBe(false)
  })

  it("clipText normalizes whitespace and truncates with ellipsis", () => {
    expect(clipText("  hello   world  ", 20)).toBe("hello world")
    expect(clipText("abcdef", 4)).toBe("abcd……")
  })
})
