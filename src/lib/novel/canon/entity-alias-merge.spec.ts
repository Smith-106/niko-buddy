import { beforeEach, describe, expect, it, vi } from "vitest"
import { parseFrontmatter } from "@/lib/frontmatter"

const files = new Map<string, string>()

vi.mock("@/commands/fs", () => ({
  archiveAndRemoveEntityPage: vi.fn(async (src: string, dst: string) => {
    const content = files.get(src) ?? ""
    files.set(dst, content)
    files.delete(src)
  }),
  createDirectory: vi.fn(async () => {}),
  fileExists: vi.fn(async (path: string) => files.has(path)),
  readFile: vi.fn(async (path: string) => {
    const v = files.get(path)
    if (v === undefined) throw new Error(`ENOENT: ${path}`)
    return v
  }),
  writeFileAtomic: vi.fn(async (path: string, content: string) => {
    files.set(path, content)
  }),
}))

vi.mock("./entity-subdir-resolver", () => ({
  resolveEntityPath: vi.fn(async (pp: string, slug: string) => `${pp}/wiki/entities/characters/${slug}.md`),
  listEntityFiles: vi.fn(async (pp: string) =>
    [...files.keys()]
      .filter((p) => p.startsWith(`${pp}/wiki/entities/`) && p.endsWith(".md"))
      .map((path) => ({ path, name: path.split("/").pop() ?? "" })),
  ),
}))

vi.mock("./entity-alias-store", () => ({
  loadEntityAliases: vi.fn(async () => ({ version: 1, aliases: {}, updatedAt: "" })),
  mergeEntityAliasesIntoStore: vi.fn((store: { version: 1; aliases: Record<string, string[]>; updatedAt: string }, canonical: string, aliases: string[]) => ({
    ...store,
    aliases: { ...store.aliases, [canonical]: [...new Set([...(store.aliases[canonical] ?? []), ...aliases])] },
  })),
  saveEntityAliases: vi.fn(async () => {}),
}))

vi.mock("./wiki-index-sync", () => ({
  syncWikiIndex: vi.fn(async () => ({ updated: true })),
}))

vi.mock("./wiki-root-display", () => ({
  resolveProjectKnowledgeDirName: vi.fn(async () => "wiki"),
  toProjectKnowledgeDisplayPath: vi.fn((_pp: string, p: string) => p),
}))

const ftsMocks = vi.hoisted(() => ({
  upsertWikiFtsNative: vi.fn(async () => ({ updated: true, skippedDraft: false, relPath: "", virtualPath: "" })),
  deleteWikiFtsNative: vi.fn(async () => ({ deleted: true, relPath: "" })),
}))

vi.mock("../context/wiki-fts-native", () => ftsMocks)

import { mergeEntityAliases } from "./entity-alias-merge"

describe("entity-alias-merge (#127.5)", () => {
  beforeEach(() => {
    files.clear()
    vi.clearAllMocks()
  })

  it("preserves multiline YAML lists (aliases/tags/related), skips frontmatter & fenced code blocks in replaceWikilinks, and syncs FTS", async () => {
    const pp = "/book"
    files.set(
      `${pp}/wiki/entities/characters/林逸.md`,
      [
        "---",
        "type: entity",
        "title: 林逸",
        "aliases:",
        "  - 林师兄",
        "tags:",
        "  - character",
        "  - protagonist",
        "related:",
        "  - 青云宗",
        "---",
        "",
        "# 林逸",
        "",
        "主角简介。",
      ].join("\n"),
    )
    files.set(
      `${pp}/wiki/entities/characters/林小子.md`,
      [
        "---",
        "type: entity",
        "aliases:",
        "  - 小林",
        "tags:",
        "  - outer-disciple",
        "related:",
        "  - 玄铁剑",
        "---",
        "",
        "# 林小子",
        "",
        "- [[青云宗]] — 属于",
      ].join("\n"),
    )
    files.set(
      `${pp}/wiki/entities/characters/师叔.md`,
      [
        "---",
        "type: entity",
        "related:",
        "  - \"[[林小子]]\"",
        "---",
        "",
        "# 师叔",
        "",
        "他曾指点过 [[林小子]] 与 [[林小子|那小子]]。",
        "",
        "```md",
        "代码示例里的 [[林小子]] 不得被改写",
        "```",
        "",
        "行内代码 `[[林小子]]` 也不得被改写。",
      ].join("\n"),
    )

    const res = await mergeEntityAliases(pp, {
      canonicalName: "林逸",
      aliasNames: ["林小子"],
      entityType: "character",
    })

    expect(res.ok).toBe(true)
    expect(res.rewrittenBacklinks).toBe(2)

    // 规范页多行 YAML 列表无损合并、无孤立 `- xxx` 残留
    const mergedRaw = files.get(`${pp}/wiki/entities/characters/林逸.md`)!
    const parsed = parseFrontmatter(mergedRaw)
    expect(parsed.frontmatter).not.toBeNull()
    expect(parsed.frontmatter?.aliases).toEqual(expect.arrayContaining(["林师兄", "小林", "林小子"]))
    expect(parsed.frontmatter?.tags).toEqual(expect.arrayContaining(["character", "protagonist", "outer-disciple"]))
    expect(parsed.frontmatter?.related).toEqual(expect.arrayContaining(["青云宗", "玄铁剑"]))

    // 回链替换跳过 frontmatter、围栏代码块与行内代码
    const uncleRaw = files.get(`${pp}/wiki/entities/characters/师叔.md`)!
    expect(uncleRaw).toContain('  - "[[林小子]]"')
    expect(uncleRaw).toContain("他曾指点过 [[林逸]] 与 [[林逸|那小子]]。")
    expect(uncleRaw).toContain("代码示例里的 [[林小子]] 不得被改写")
    expect(uncleRaw).toContain("行内代码 `[[林小子]]` 也不得被改写。")

    // 触发跨存储 FTS 同步
    expect(ftsMocks.upsertWikiFtsNative).toHaveBeenCalledWith(pp, `${pp}/wiki/entities/characters/林逸.md`)
    expect(ftsMocks.upsertWikiFtsNative).toHaveBeenCalledWith(pp, `${pp}/wiki/entities/characters/师叔.md`)
    expect(ftsMocks.deleteWikiFtsNative).toHaveBeenCalledWith(pp, `${pp}/wiki/entities/characters/林小子.md`)
  })
})
