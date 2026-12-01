import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  fileExists: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      fileExists: mocks.fileExists,
    
  }
})

import {
  arePathsEqual,
  getFileName,
  getFileStem,
  getRelativePath,
  getUniqueOutlinePath,
  hasUnsafeEncodedPathTokens,
  isAbsolutePath,
  isFilesystemRootPath,
  isPathInside,
  joinPath,
  normalizeLexicalPath,
  normalizePath,
  sanitizeFileStem,
  validateLexicalAbsoluteNonRootDirPath,
} from "./path-utils"

beforeEach(() => {
  vi.clearAllMocks()
})

describe("normalizePath / joinPath / getFileName / getFileStem", () => {
  it("normalizes backslashes and joins segments", () => {
    expect(normalizePath("C:\\a\\b")).toBe("C:/a/b")
    expect(joinPath("a/", "/b/", "c")).toBe("a/b/c")
    expect(joinPath("a", "b")).toBe("a/b")
  })

  it("extracts file names and stems", () => {
    expect(getFileName("C:\\dir\\file.md")).toBe("file.md")
    expect(getFileName("plain")).toBe("plain")
    expect(getFileStem("a/b/c.tar.gz")).toBe("c.tar")
    expect(getFileStem("noext")).toBe("noext")
  })
})

describe("sanitizeFileStem", () => {
  it("strips directory components and traversal", () => {
    expect(sanitizeFileStem("../../etc/passwd")).toBe("passwd")
    expect(sanitizeFileStem("a\\b\\c.txt")).toBe("c.txt")
  })

  it("drops control characters and drive letters", () => {
    expect(sanitizeFileStem("C:\\evil\u0000name")).toBe("evilname")
    expect(sanitizeFileStem("C:/file.pdf")).toBe("file.pdf")
  })

  it("falls back for nullish input", () => {
    expect(sanitizeFileStem(undefined as unknown as string)).toBe("unnamed-source")
    expect(sanitizeFileStem(null as unknown as string)).toBe("unnamed-source")
  })

  it("collapses leading dots/colons and falls back for empty results", () => {
    expect(sanitizeFileStem("..hidden")).toBe("hidden")
    expect(sanitizeFileStem("...")).toBe("unnamed-source")
    expect(sanitizeFileStem("")).toBe("unnamed-source")
    expect(sanitizeFileStem("   ")).toBe("unnamed-source")
  })
})

describe("getRelativePath", () => {
  it("returns the relative portion when under base", () => {
    expect(getRelativePath("/p/a/b.md", "/p/a")).toBe("b.md")
    expect(getRelativePath("C:/p/a/b.md", "C:\\p\\a\\")).toBe("b.md")
  })

  it("returns the full path when not under base", () => {
    expect(getRelativePath("/x/y.md", "/p/a")).toBe("/x/y.md")
  })
})

describe("isAbsolutePath", () => {
  it("detects unix and windows absolute paths", () => {
    expect(isAbsolutePath("/foo/bar")).toBe(true)
    expect(isAbsolutePath("C:\\foo")).toBe(true)
    expect(isAbsolutePath("C:/foo")).toBe(true)
    expect(isAbsolutePath("\\\\server\\share")).toBe(true)
    expect(isAbsolutePath("//server/share")).toBe(true)
  })

  it("rejects relative and empty paths", () => {
    expect(isAbsolutePath("foo/bar")).toBe(false)
    expect(isAbsolutePath("")).toBe(false)
  })
})

describe("getUniqueOutlinePath", () => {
  it("returns the first path when free", async () => {
    mocks.fileExists.mockResolvedValue(false)
    await expect(getUniqueOutlinePath("/p", "ch1.md")).resolves.toBe("/p/ch1.md")
    expect(mocks.fileExists).toHaveBeenCalledWith("/p/ch1.md")
  })

  it("appends -2..-N suffixes until a free name is found", async () => {
    mocks.fileExists
      .mockResolvedValueOnce(true) // ch1.md
      .mockResolvedValueOnce(true) // ch1-2.md
      .mockResolvedValueOnce(false) // ch1-3.md
    await expect(getUniqueOutlinePath("/p", "ch1.md")).resolves.toBe("/p/ch1-3.md")
  })

  it("handles extensionless names", async () => {
    mocks.fileExists
      .mockResolvedValueOnce(true) // outline
      .mockResolvedValueOnce(false) // outline-2
    await expect(getUniqueOutlinePath("/p", "outline")).resolves.toBe("/p/outline-2")
  })

  it("falls back to a Date.now() suffix after exhausting 2..99", async () => {
    mocks.fileExists.mockResolvedValue(true)
    const now = Date.now()
    vi.spyOn(Date, "now").mockReturnValue(now)
    await expect(getUniqueOutlinePath("/p", "ch.md")).resolves.toBe(`/p/ch-${now}.md`)
  })
})

describe("isPathInside / normalizeLexicalPath / hasUnsafeEncodedPathTokens", () => {
  it("folds ASCII case on Windows drives and UNC shares only", () => {
    expect(isPathInside("C:\\Proj\\Sub\\a.md", "c:/proj")).toBe(true)
    expect(isPathInside("C:\\Proj\\a.md", "C:/proj")).toBe(true)
    expect(isPathInside("D:/proj/a.md", "C:/proj")).toBe(false)
    expect(isPathInside("\\\\SERVER\\Share\\sub\\a.md", "//server/share/Sub")).toBe(true)
    expect(isPathInside("\\\\SERVER\\Other\\a.md", "//server/share")).toBe(false)
  })

  it("keeps POSIX and relative comparisons case-sensitive", () => {
    expect(isPathInside("/proj/sub/a.md", "/proj")).toBe(true)
    expect(isPathInside("/proj", "/proj")).toBe(true)
    expect(isPathInside("/Proj/a.md", "/proj")).toBe(false)
    expect(isPathInside("/proj/Sub/a.md", "/proj/sub")).toBe(false)
  })

  it("rejects prefix collisions across POSIX, Windows, and UNC paths", () => {
    expect(isPathInside("/proj2/a.md", "/proj")).toBe(false)
    expect(isPathInside("C:/proj2/a.md", "C:/proj")).toBe(false)
    expect(isPathInside("//server/share2/a.md", "//server/share")).toBe(false)
  })

  it("normalizes lexical . and .. and blocks root escapes", () => {
    expect(isPathInside("/proj/a/../b.md", "/proj")).toBe(true)
    expect(isPathInside("/proj/wiki/../.niko-buddy/simulations/a.json", "/proj/.niko-buddy/simulations")).toBe(true)
    expect(isPathInside("/proj/a/../../other/b.md", "/proj")).toBe(false)
    expect(isPathInside("/proj/../../etc/passwd", "/proj")).toBe(false)
    expect(isPathInside("C:/proj/../../Windows/win.ini", "C:/proj")).toBe(false)
    expect(isPathInside("//server/share/../other/x.md", "//server/share")).toBe(false)
    expect(normalizeLexicalPath("/proj/wiki/../.niko-buddy/simulations")).toBe(
      "/proj/.niko-buddy/simulations",
    )
    expect(normalizeLexicalPath("/proj/../../etc/passwd")).toBeNull()
  })

  it("rejects empty paths, control chars, drive-relative paths, and unsafe encodings", () => {
    expect(isPathInside("", "/proj")).toBe(false)
    expect(isPathInside("/proj", "")).toBe(false)
    expect(isPathInside("/proj/a\0b.md", "/proj")).toBe(false)
    expect(isPathInside("C:foo.md", "C:/proj")).toBe(false)
    expect(hasUnsafeEncodedPathTokens("%2e%2e/secret.json")).toBe(true)
    expect(hasUnsafeEncodedPathTokens("%252e%252e%252fetc/passwd")).toBe(true)
    expect(hasUnsafeEncodedPathTokens("..%2fsecret.json")).toBe(true)
    expect(hasUnsafeEncodedPathTokens("a\0.md")).toBe(true)
    expect(hasUnsafeEncodedPathTokens("%c0%ae/secret")).toBe(true)
    expect(hasUnsafeEncodedPathTokens("50% done.md")).toBe(false)
    expect(hasUnsafeEncodedPathTokens("sub/%E7%AC%AC1%E7%AB%A0.md")).toBe(false)
  })
})

describe("arePathsEqual / isFilesystemRootPath", () => {
  it("matches trailing slashes and folds ASCII case only on Windows drives and UNC paths", () => {
    expect(arePathsEqual("C:\\Users\\Niko\\Book\\", "c:/users/niko/book")).toBe(true)
    expect(arePathsEqual("\\\\SERVER\\Share\\Demo\\", "//server/share/demo")).toBe(true)
    expect(arePathsEqual("/proj/book/", "/proj/book")).toBe(true)
    expect(arePathsEqual("/proj/Book", "/proj/book")).toBe(false)
    expect(arePathsEqual("C:\\Users\\Niko\\Book\\sub", "c:/users/niko/book")).toBe(false)
    expect(arePathsEqual("", "/proj/book")).toBe(false)
    expect(arePathsEqual("/proj/../../etc", "/etc")).toBe(false)
  })

  it("identifies POSIX, Windows drive, verbatim, and UNC roots while allowing child dirs", () => {
    expect(isFilesystemRootPath("/")).toBe(true)
    expect(isFilesystemRootPath("C:\\")).toBe(true)
    expect(isFilesystemRootPath("c:/")).toBe(true)
    expect(isFilesystemRootPath("\\\\?\\C:\\")).toBe(true)
    expect(isFilesystemRootPath("//server/share")).toBe(true)
    expect(isFilesystemRootPath("\\\\?\\UNC\\server\\share")).toBe(true)

    expect(isFilesystemRootPath("/novels")).toBe(false)
    expect(isFilesystemRootPath("C:/novels")).toBe(false)
    expect(isFilesystemRootPath("//server/share/novels")).toBe(false)
    expect(isFilesystemRootPath("")).toBe(false)
    expect(isFilesystemRootPath("   ")).toBe(false)
  })

  it("rejects device namespace and malformed UNC server/share segments", () => {
    const malformedInputs: Array<{
      input: string
      expectedCode: "relative_segment" | "invalid_format"
    }> = [
      { input: "\\\\.\\C:\\Windows", expectedCode: "relative_segment" },
      { input: "\\\\.\\PhysicalDrive0\\x", expectedCode: "relative_segment" },
      { input: "//../share", expectedCode: "relative_segment" },
      { input: "//server/..", expectedCode: "relative_segment" },
      { input: "//server/C:/x", expectedCode: "invalid_format" },
      { input: "//server/share?", expectedCode: "invalid_format" },
      { input: "\\\\?\\UNC\\.\\C:\\Windows", expectedCode: "relative_segment" },
      { input: "\\\\?\\UNC\\server\\..", expectedCode: "relative_segment" },
    ]

    for (const { input, expectedCode } of malformedInputs) {
      expect(normalizeLexicalPath(input)).toBeNull()
      expect(isFilesystemRootPath(input)).toBe(false)
      expect(validateLexicalAbsoluteNonRootDirPath(input)).toEqual({
        ok: false,
        code: expectedCode,
      })
    }
  })

  it("validates lexical absolute non-root directory paths with configurable checks", () => {
    expect(validateLexicalAbsoluteNonRootDirPath("/novels/book")).toEqual({
      ok: true,
      normalizedPath: "/novels/book",
    })

    expect(validateLexicalAbsoluteNonRootDirPath("")).toEqual({
      ok: false,
      code: "empty",
    })
    expect(validateLexicalAbsoluteNonRootDirPath("/novels/\u0000secret")).toEqual({
      ok: false,
      code: "control_char",
    })
    expect(validateLexicalAbsoluteNonRootDirPath("/novels/%2e%2e/secret")).toEqual({
      ok: false,
      code: "encoded_traversal",
    })

    expect(
      validateLexicalAbsoluteNonRootDirPath("  /novels/book  ", {
        allowOuterWhitespace: false,
      }),
    ).toEqual({
      ok: false,
      code: "whitespace_padding",
    })
    expect(
      validateLexicalAbsoluteNonRootDirPath("  /novels/book  ", {
        allowOuterWhitespace: true,
      }),
    ).toEqual({
      ok: true,
      normalizedPath: "/novels/book",
    })

    expect(
      validateLexicalAbsoluteNonRootDirPath("relative/../dir", {
        checkAbsoluteFirst: true,
      }),
    ).toEqual({
      ok: false,
      code: "not_absolute",
    })
    expect(
      validateLexicalAbsoluteNonRootDirPath("relative/../dir", {
        checkAbsoluteFirst: false,
      }),
    ).toEqual({
      ok: false,
      code: "relative_segment",
    })

    for (const root of ["/", "C:/", "//server/share", "\\\\?\\UNC\\server\\share"]) {
      const result = validateLexicalAbsoluteNonRootDirPath(root)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.code).toBe("filesystem_root")
      }
    }
  })
})
