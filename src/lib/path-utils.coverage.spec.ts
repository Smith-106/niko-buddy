import { describe, expect, it } from "vitest"
import {
  isFilesystemRootPath,
  isPathInside,
  normalizeLexicalPath,
  validateLexicalAbsoluteNonRootDirPath,
} from "./path-utils"

describe("path-utils branch coverage", () => {
  it("normalizes relative lexical paths including parent traversal and dot root", () => {
    expect(normalizeLexicalPath("a/b/../c")).toBe("a/c")
    expect(normalizeLexicalPath("../a")).toBe("../a")
    expect(normalizeLexicalPath("../../a")).toBe("../../a")
    expect(normalizeLexicalPath(".")).toBe(".")
    expect(normalizeLexicalPath("a/..")).toBe(".")
  })

  it("rejects colons in Windows/UNC segments and malformed verbatim/UNC forms", () => {
    expect(normalizeLexicalPath("C:/dir/stream:ads")).toBeNull()
    expect(normalizeLexicalPath("//srv/share/file:ads")).toBeNull()
    expect(normalizeLexicalPath("// srv/share/file")).toBeNull()
    expect(normalizeLexicalPath("//srv/ share/file")).toBeNull()
    expect(normalizeLexicalPath("//?/UNC/srv/share/../../escape")).toBeNull()
    expect(normalizeLexicalPath("//?/UNC/onlyserver")).toBeNull()
    expect(normalizeLexicalPath("//?/UNC")).toBeNull()
    expect(normalizeLexicalPath("//?/C:")).toBe("C:/")
    expect(normalizeLexicalPath("//?/C:/..")).toBeNull()
    expect(normalizeLexicalPath("//?/Volume{0000}/dir")).toBeNull()
    expect(normalizeLexicalPath("//onlyserver")).toBeNull()
  })

  it("covers shorter child in isPathInside, non-string root check, and relative dir rejection", () => {
    expect(isPathInside("/a", "/a/b")).toBe(false)
    expect(isFilesystemRootPath(123 as unknown as string)).toBe(false)
    expect(isFilesystemRootPath("//?/C:")).toBe(true)
    expect(isFilesystemRootPath("//?/UNC/srv/share")).toBe(true)

    expect(validateLexicalAbsoluteNonRootDirPath(null)).toEqual({ ok: false, code: "empty" })
    expect(validateLexicalAbsoluteNonRootDirPath("relative/project")).toEqual({
      ok: false,
      code: "not_absolute",
    })
    // L261: percent-encoded control char, L262: percent-encoded traversal
    expect(validateLexicalAbsoluteNonRootDirPath("/tmp/%00")).toEqual({
      ok: false,
      code: "encoded_traversal",
    })
    expect(validateLexicalAbsoluteNonRootDirPath("/tmp/%2e%2e/etc")).toEqual({
      ok: false,
      code: "encoded_traversal",
    })
  })
})
