// SPDX-License-Identifier: MIT
// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"

const memFs = new Map<string, string>()
const dirFiles = new Map<string, Array<{ name: string; path: string; is_dir: boolean }>>()

vi.mock("@/commands/fs", () => ({
  fileExists: vi.fn(async (p: string) => memFs.has(p) || dirFiles.has(p)),
  listDirectory: vi.fn(async (dir: string) => {
    const entries = dirFiles.get(dir)
    if (!entries) throw new Error(`ENOENT: ${dir}`)
    return entries
  }),
  readFile: vi.fn(async (p: string) => {
    const content = memFs.get(p)
    if (content === undefined) throw new Error(`ENOENT: ${p}`)
    return content
  }),
  writeFileAtomic: vi.fn(async (p: string, content: string) => {
    memFs.set(p, content)
  }),
}))

import { syncWikiIndex } from "./wiki-index-sync"

beforeEach(() => {
  memFs.clear()
  dirFiles.clear()
  vi.clearAllMocks()
})

describe("syncWikiIndex (Issue #90 / #114 QM/ priority & draft exclusion)", () => {
  it("prefers QM/ over wiki/ and excludes draft chapter files", async () => {
    dirFiles.set("/book/QM", [
      { name: "chapters", path: "/book/QM/chapters", is_dir: true },
      { name: "concepts", path: "/book/QM/concepts", is_dir: true },
    ])
    dirFiles.set("/book/wiki", [
      { name: "chapters", path: "/book/wiki/chapters", is_dir: true },
    ])
    dirFiles.set("/book/QM/chapters", [
      { name: "chapter-001.md", path: "/book/QM/chapters/chapter-001.md", is_dir: false },
      { name: "chapter-002-draft.md", path: "/book/QM/chapters/chapter-002-draft.md", is_dir: false },
      { name: "chapter-003.draft.md", path: "/book/QM/chapters/chapter-003.draft.md", is_dir: false },
      { name: "draft.md", path: "/book/QM/chapters/draft.md", is_dir: false },
    ])
    dirFiles.set("/book/wiki/chapters", [
      { name: "legacy-chapter-001.md", path: "/book/wiki/chapters/legacy-chapter-001.md", is_dir: false },
    ])
    dirFiles.set("/book/QM/concepts", [
      { name: "青云宗.md", path: "/book/QM/concepts/青云宗.md", is_dir: false },
    ])

    const result = await syncWikiIndex("/book")
    expect(result.updated).toBe(true)
    expect(result.indexPath).toBe("/book/QM/index.md")
    expect(result.counts.chapters).toBe(1)
    expect(result.counts.settings).toBe(1)

    const written = memFs.get("/book/QM/index.md")
    expect(written).toBeDefined()
    expect(written).toContain("- [[chapter-001]]")
    expect(written).toContain("- [[青云宗]]")
    expect(written).not.toContain("legacy-chapter-001")
    expect(written).not.toContain("chapter-002-draft")
    expect(written).not.toContain("chapter-003.draft")
    expect(written).not.toContain("[[draft]]")
    expect(memFs.has("/book/wiki/index.md")).toBe(false)
  })

  it("falls back to legacy wiki/ when QM/ does not exist", async () => {
    dirFiles.set("/legacy/wiki", [
      { name: "outlines", path: "/legacy/wiki/outlines", is_dir: true },
    ])
    dirFiles.set("/legacy/wiki/outlines", [
      { name: "main.md", path: "/legacy/wiki/outlines/main.md", is_dir: false },
    ])

    const result = await syncWikiIndex("/legacy")
    expect(result.updated).toBe(true)
    expect(result.indexPath).toBe("/legacy/wiki/index.md")
    expect(result.counts.outlines).toBe(1)
    const written = memFs.get("/legacy/wiki/index.md")
    expect(written).toContain("- [[main]]")
  })
})
