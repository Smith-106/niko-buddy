// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import { sha256HexSync } from "@/lib/chunk-fingerprint"
import type { FileNode } from "@/types/wiki"
import {
  applyChapterTitleSync,
  previewChapterTitleSync,
  type ChapterTitleSyncFsDeps,
} from "./chapter-title-sync"

function createVirtualBookFs(initialFiles: Record<string, string>) {
  const files = new Map<string, string>(
    Object.entries(initialFiles).map(([k, v]) => [k.replace(/\\/g, "/"), v]),
  )
  let currentNowMs = Date.parse("2026-12-31T08:00:00.000Z")

  const readFileMock = vi.fn(async (p: string) => {
    const key = p.replace(/\\/g, "/")
    const val = files.get(key)
    if (val === undefined) throw new Error(`ENOENT: no such file ${key}`)
    return val
  })
  const writeFileAtomicMock = vi.fn(async (p: string, content: string) => {
    files.set(p.replace(/\\/g, "/"), content)
  })
  const fileExistsMock = vi.fn(async (p: string) => files.has(p.replace(/\\/g, "/")))
  const listDirectoryMock = vi.fn(async (dirPath: string): Promise<FileNode[]> => {
    const prefix = `${dirPath.replace(/\\/g, "/").replace(/\/+$/, "")}/`
    const nodes: FileNode[] = []
    for (const filePath of files.keys()) {
      if (!filePath.startsWith(prefix)) continue
      const rest = filePath.slice(prefix.length)
      if (rest.includes("/")) continue
      nodes.push({ name: rest, path: filePath, is_dir: false })
    }
    if (nodes.length === 0) {
      throw new Error(`ENOENT: no such directory ${dirPath}`)
    }
    return nodes
  })

  const deps: ChapterTitleSyncFsDeps = {
    readFile: readFileMock,
    writeFileAtomic: writeFileAtomicMock,
    fileExists: fileExistsMock,
    listDirectory: listDirectoryMock,
    nowMs: () => currentNowMs,
    nowIso: () => new Date(currentNowMs).toISOString(),
  }

  return {
    files,
    deps,
    mocks: { readFileMock, writeFileAtomicMock, fileExistsMock, listDirectoryMock },
    advanceTime: (ms: number) => {
      currentNowMs += ms
    },
  }
}

function buildFixtureProjectFiles() {
  const ch12Body = "\n林渊推开铁门，看着满地残片，冷笑一声。\n第二段正文逐字不动！\n"
  const ch12Raw = `---\ntitle: 寒梅映雪剑如霜\nchapter_number: 12\n---\n# 第12章 寒梅映雪剑如霜\n${ch12Body}`
  const ch15Body = "苏青站在悬崖边，风声呼啸，一字不差。\r\n"
  const ch15Raw = `# 孤影寒灯\r\n${ch15Body}`

  return {
    ch12Body,
    ch15Body,
    files: {
      "C:/book/QM/chapters/012-old.md": ch12Raw,
      "C:/book/wiki/chapters/015-compat.md": ch15Raw,
      "C:/book/QM/overview.md": [
        "# 作品概览",
        "<!-- niko-buddy:auto-progress:start -->",
        "- 最新定稿章节：第 15 章《孤影寒灯》",
        "<!-- niko-buddy:auto-progress:end -->",
        "- 第12章《寒梅映雪剑如霜》",
      ].join("\n"),
      "C:/book/.novel/outline-model.json": JSON.stringify({
        schemaVersion: 2,
        updatedAt: "2026-12-01T00:00:00.000Z",
        volumes: [
          {
            number: 1,
            title: "第一卷",
            chapters: [
              { id: "v01c012", volume: 1, chapter: 12, title: "寒梅映雪剑如霜", updatedAt: "2026-12-01" },
              { id: "v01c015", volume: 1, chapter: 15, title: "孤影寒灯", updatedAt: "2026-12-01" },
            ],
          },
        ],
      }),
      "C:/book/.novel/summaries-store.json": JSON.stringify({
        version: 1,
        domain: "summaries",
        chapterSummaries: {
          lastUpdated: "2026-12-01T00:00:00.000Z",
          entries: [
            { chapter: 12, title: "寒梅映雪剑如霜", happened: "在寒梅映雪剑如霜一章中林渊破门。" },
            { chapter: 15, happened: "孤影寒灯下苏青立誓。" },
          ],
        },
      }),
      "C:/book/.novel/timeline.json": JSON.stringify({
        version: 1,
        serial: 5,
        updatedAt: "2026-12-01T00:00:00.000Z",
        entries: [
          { chapterNumber: 12, title: "寒梅映雪剑如霜", event: "寒梅映雪剑如霜：林渊破门" },
          { chapterNumber: 15, chapterTitle: "孤影寒灯", event: "悬崖立誓" },
        ],
      }),
      "C:/book/.novel/chapter-ingest-output/012.output.json": JSON.stringify({
        snapshotWikiFields: {
          chapterNumber: 12,
          title: "寒梅映雪剑如霜",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
        searchIndexText: { documentId: "chapter:12", title: "寒梅映雪剑如霜", sections: [] },
        wikiUpdatePatch: {
          sharedWiki: true,
          entries: [
            {
              entryId: "chapter:12",
              entryType: "chapter",
              title: "寒梅映雪剑如霜",
              fields: { chapterNumber: 12, title: "寒梅映雪剑如霜", updatedAt: "2026-12-01" },
            },
          ],
        },
      }),
      "C:/book/.novel/chapter-ingest-output/012.search-index.json": JSON.stringify({
        documentId: "chapter:12",
        title: "寒梅映雪剑如霜",
        sections: [{ name: "摘要", content: "林渊破门", weight: 3 }],
      }),
      "C:/book/QM/outlines/vol-01-outline.md": "## 第一卷\n- 第12章 寒梅映雪剑如霜\n- 第15章《孤影寒灯》\n",
      "C:/book/QM/log.md": "- 2026-12-01 `chapter_accept` 完成第12章《寒梅映雪剑如霜》 <!-- [ch-12] -->\n",
    },
  }
}

describe("chapter-title-sync two-phase preview + apply", () => {
  it("preview does zero disk writes; apply atomically syncs all chapter + metadata files with zero-byte body drift", async () => {
    const fixture = buildFixtureProjectFiles()
    const vfs = createVirtualBookFs(fixture.files)
    const newTitle12 = "我一脚踹开宗门铁门: 真相曝光全场跪了！"
    const newTitle15 = "悬崖边反杀幕后黑手，这局我赢定了！"

    const preview = await previewChapterTitleSync(
      "C:/book",
      {
        titleMap: { 12: newTitle12, 15: newTitle15 },
        updateH1: true,
      },
      vfs.deps,
    )

    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(vfs.mocks.writeFileAtomicMock).not.toHaveBeenCalled()
    expect(preview.confirmToken).toMatch(/^cts_[0-9a-f]{24}$/)
    expect(preview.titleChanges).toHaveLength(2)
    expect(preview.titleChanges[0]?.bodySha256).toBe(sha256HexSync(fixture.ch12Body))
    expect(preview.titleChanges[1]?.bodySha256).toBe(sha256HexSync(fixture.ch15Body))
    expect(Object.keys(preview.expectedFileSha256).length).toBe(10)

    const applied = await applyChapterTitleSync(
      "C:/book",
      {
        confirmToken: preview.confirmToken,
        expectedFileSha256: preview.expectedFileSha256,
      },
      vfs.deps,
    )

    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    expect(applied.updatedFileCount).toBe(10)
    expect(applied.verifiedChapterBodies[12]).toBe(sha256HexSync(fixture.ch12Body))
    expect(applied.verifiedChapterBodies[15]).toBe(sha256HexSync(fixture.ch15Body))

    // Chapter 12 has ASCII `:` so YAML-quoted; Chapter 15 is plain Chinese so unquoted; bodies byte-identical
    const ch12After = vfs.files.get("C:/book/QM/chapters/012-old.md")!
    expect(ch12After).toContain(`title: ${JSON.stringify(newTitle12)}`)
    expect(ch12After).toContain(`# 第12章 ${newTitle12}`)
    expect(ch12After.endsWith(fixture.ch12Body)).toBe(true)

    const ch15After = vfs.files.get("C:/book/wiki/chapters/015-compat.md")!
    expect(ch15After).toContain(`title: ${newTitle15}\r\n`)
    expect(ch15After).toContain(`# ${newTitle15}\r\n`)
    expect(ch15After.endsWith(fixture.ch15Body)).toBe(true)

    // Derived files updated
    expect(vfs.files.get("C:/book/QM/overview.md")).toContain(`第 15 章《${newTitle15}》`)
    expect(vfs.files.get("C:/book/QM/overview.md")).toContain(`第12章《${newTitle12}》`)

    const outlineModel = JSON.parse(vfs.files.get("C:/book/.novel/outline-model.json")!)
    expect(outlineModel.volumes[0].chapters[0].title).toBe(newTitle12)
    expect(outlineModel.volumes[0].chapters[1].title).toBe(newTitle15)

    const summaries = JSON.parse(vfs.files.get("C:/book/.novel/summaries-store.json")!)
    expect(summaries.chapterSummaries.entries[0].title).toBe(newTitle12)
    expect(summaries.chapterSummaries.entries[0].happened).toContain(newTitle12)
    expect(summaries.chapterSummaries.entries[1].happened).toContain(newTitle15)

    const timeline = JSON.parse(vfs.files.get("C:/book/.novel/timeline.json")!)
    expect(timeline.serial).toBe(6)
    expect(timeline.entries[0].title).toBe(newTitle12)
    expect(timeline.entries[0].event).toContain(newTitle12)
    expect(timeline.entries[1].chapterTitle).toBe(newTitle15)

    const ingestOut = JSON.parse(vfs.files.get("C:/book/.novel/chapter-ingest-output/012.output.json")!)
    expect(ingestOut.snapshotWikiFields.title).toBe(newTitle12)
    expect(ingestOut.searchIndexText.title).toBe(newTitle12)
    expect(ingestOut.wikiUpdatePatch.entries[0].title).toBe(newTitle12)
    expect(ingestOut.wikiUpdatePatch.entries[0].fields.title).toBe(newTitle12)

    const searchIdx = JSON.parse(vfs.files.get("C:/book/.novel/chapter-ingest-output/012.search-index.json")!)
    expect(searchIdx.title).toBe(newTitle12)

    expect(vfs.files.get("C:/book/QM/outlines/vol-01-outline.md")).toContain(newTitle12)
    expect(vfs.files.get("C:/book/QM/log.md")).toContain(newTitle12)

    // Replay same one-time confirmToken is rejected
    const replay = await applyChapterTitleSync("C:/book", { confirmToken: preview.confirmToken }, vfs.deps)
    expect(replay.ok).toBe(false)
    if (!replay.ok) expect(replay.errorCode).toBe("CONFIRM_TOKEN_ALREADY_USED")
  })

  it("aborts immediately and rolls back all written files when chapter bodySha256 drifts by even 1 byte", async () => {
    const fixture = buildFixtureProjectFiles()
    const vfs = createVirtualBookFs(fixture.files)
    const originalSnapshot = new Map(vfs.files)

    const preview = await previewChapterTitleSync(
      "C:/book",
      { titleMap: { 12: "新标题十二", 15: "新标题十五" }, updateH1: false },
      vfs.deps,
    )
    expect(preview.ok).toBe(true)
    if (!preview.ok) return

    // Simulate subtle 1-byte body corruption when writing chapter 15
    const baseWriter = vfs.deps.writeFileAtomic!
    const corruptingDeps: ChapterTitleSyncFsDeps = {
      ...vfs.deps,
      writeFileAtomic: vi.fn(async (p: string, content: string) => {
        if (p.endsWith("015-compat.md") && content.includes("新标题十五")) {
          await baseWriter(p, `${content}X`)
          return
        }
        await baseWriter(p, content)
      }),
    }

    const applied = await applyChapterTitleSync(
      "C:/book",
      { confirmToken: preview.confirmToken },
      corruptingDeps,
    )

    expect(applied.ok).toBe(false)
    if (!applied.ok) {
      expect(applied.errorCode).toBe("BODY_SHA256_MISMATCH")
      expect(applied.rolledBack).toBe(true)
      expect(applied.rollbackErrors).toEqual([])
      expect(applied.failedPath).toBe("C:/book/wiki/chapters/015-compat.md")
    }
    // Both chapter 12 (already written before ch15) and chapter 15 restored byte-for-byte
    for (const [k, v] of originalSnapshot.entries()) {
      expect(vfs.files.get(k)).toBe(v)
    }
  })

  it("rolls back atomically when a mid-transaction write throws and reports rollbackErrors if rollback also fails", async () => {
    const fixture = buildFixtureProjectFiles()
    const vfs = createVirtualBookFs(fixture.files)
    const originalSnapshot = new Map(vfs.files)

    const preview = await previewChapterTitleSync(
      "C:/book",
      { titleMap: { 12: "新标题A" }, syncOutlines: false, syncLog: false },
      vfs.deps,
    )
    expect(preview.ok).toBe(true)
    if (!preview.ok) return

    const baseWriter = vfs.deps.writeFileAtomic!
    let writeCount = 0
    const failingDeps: ChapterTitleSyncFsDeps = {
      ...vfs.deps,
      writeFileAtomic: vi.fn(async (p: string, content: string) => {
        writeCount += 1
        if (writeCount === 3) {
          throw new Error("ENOSPC: disk full")
        }
        await baseWriter(p, content)
      }),
    }

    const failed = await applyChapterTitleSync("C:/book", { confirmToken: preview.confirmToken }, failingDeps)
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.errorCode).toBe("WRITE_FAILED_ROLLED_BACK")
      expect(failed.rolledBack).toBe(true)
      expect(failed.rollbackErrors).toEqual([])
    }
    for (const [k, v] of originalSnapshot.entries()) {
      expect(vfs.files.get(k)).toBe(v)
    }

    // Also test rollback error capture
    const preview2 = await previewChapterTitleSync(
      "C:/book",
      { titleMap: { 12: "新标题B" }, syncOutlines: false, syncLog: false },
      vfs.deps,
    )
    expect(preview2.ok).toBe(true)
    if (!preview2.ok) return
    let calls = 0
    const doubleFailDeps: ChapterTitleSyncFsDeps = {
      ...vfs.deps,
      writeFileAtomic: vi.fn(async (p: string, content: string) => {
        calls += 1
        if (calls === 1) {
          await baseWriter(p, content)
          return
        }
        throw new Error("disk dead")
      }),
    }
    const failed2 = await applyChapterTitleSync("C:/book", { confirmToken: preview2.confirmToken }, doubleFailDeps)
    expect(failed2.ok).toBe(false)
    if (!failed2.ok) {
      expect(failed2.rolledBack).toBe(false)
      expect(failed2.rollbackErrors.length).toBeGreaterThan(0)
    }
  })

  it("enforces token validation (unknown, expired, wrong project) and CAS drift detection before writing", async () => {
    const fixture = buildFixtureProjectFiles()
    const vfs = createVirtualBookFs(fixture.files)

    const unknown = await applyChapterTitleSync("C:/book", { confirmToken: "cts_missing" }, vfs.deps)
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.errorCode).toBe("INVALID_CONFIRM_TOKEN")

    // Project mismatch + expiry
    const preview = await previewChapterTitleSync(
      "C:/book",
      { titleMap: { 12: "新标题C" }, tokenTtlMs: 1000 },
      vfs.deps,
    )
    expect(preview.ok).toBe(true)
    if (!preview.ok) return

    const wrongProj = await applyChapterTitleSync("C:/other", { confirmToken: preview.confirmToken }, vfs.deps)
    expect(wrongProj.ok).toBe(false)
    if (!wrongProj.ok) expect(wrongProj.errorCode).toBe("CONFIRM_TOKEN_PROJECT_MISMATCH")

    const wrongCallerCas = await applyChapterTitleSync(
      "C:/book",
      { confirmToken: preview.confirmToken, expectedFileSha256: { "C:/book/QM/chapters/012-old.md": "wrong" } },
      vfs.deps,
    )
    expect(wrongCallerCas.ok).toBe(false)
    if (!wrongCallerCas.ok) expect(wrongCallerCas.errorCode).toBe("CAS_HASH_MISMATCH")

    vfs.advanceTime(5000)
    const expired = await applyChapterTitleSync("C:/book", { confirmToken: preview.confirmToken }, vfs.deps)
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.errorCode).toBe("CONFIRM_TOKEN_EXPIRED")

    // External disk mutation between preview and apply -> CAS_HASH_MISMATCH with zero writes
    const preview2 = await previewChapterTitleSync("C:/book", { titleMap: { 12: "新标题D" } }, vfs.deps)
    expect(preview2.ok).toBe(true)
    if (!preview2.ok) return
    vfs.files.set("C:/book/QM/overview.md", `${vfs.files.get("C:/book/QM/overview.md")}\n外部修改`)
    vfs.mocks.writeFileAtomicMock.mockClear()

    const casConflict = await applyChapterTitleSync("C:/book", { confirmToken: preview2.confirmToken }, vfs.deps)
    expect(casConflict.ok).toBe(false)
    if (!casConflict.ok) {
      expect(casConflict.errorCode).toBe("CAS_HASH_MISMATCH")
      expect(casConflict.failedPath).toBe("C:/book/QM/overview.md")
    }
    expect(vfs.mocks.writeFileAtomicMock).not.toHaveBeenCalled()
  })

  it("handles invalid titleMap, duplicate chapter conflict, missing chapter, and malformed derived JSON warnings", async () => {
    const vfs = createVirtualBookFs({
      "C:/book/QM/chapters/001-a.md": "---\ntitle: 旧1\n---\n正文1",
      "C:/book/QM/chapters/第1章-b.md": "---\ntitle: 旧1重复\n---\n正文1b",
      "C:/book/QM/chapters/no-num.md": "---\nchapter_number: 2\n---\n正文2",
      "C:/book/.novel/outline-model.json": "{broken",
      "C:/book/.novel/summaries-store.json": "{broken",
      "C:/book/.novel/timeline.json": "{broken",
      "C:/book/.novel/chapter-ingest-output/002.output.json": "{broken",
      "C:/book/.novel/chapter-ingest-output/002.search-index.json": "{broken",
    })

    const emptyMap = await previewChapterTitleSync("C:/book", { titleMap: {} }, vfs.deps)
    expect(emptyMap.ok).toBe(false)
    if (!emptyMap.ok) expect(emptyMap.errorCode).toBe("INVALID_TITLE_MAP")

    const newlineTitle = await previewChapterTitleSync("C:/book", { titleMap: { 2: "坏\n标题" } }, vfs.deps)
    expect(newlineTitle.ok).toBe(false)
    if (!newlineTitle.ok) expect(newlineTitle.errorCode).toBe("INVALID_TITLE_MAP")

    const blankTitle = await previewChapterTitleSync("C:/book", { titleMap: { 2: "   " } }, vfs.deps)
    expect(blankTitle.ok).toBe(false)
    if (!blankTitle.ok) expect(blankTitle.errorCode).toBe("INVALID_TITLE_MAP")

    const dup = await previewChapterTitleSync("C:/book", { titleMap: { 1: "新1" } }, vfs.deps)
    expect(dup.ok).toBe(false)
    if (!dup.ok) {
      expect(dup.errorCode).toBe("DUPLICATE_CHAPTER_FILE_CONFLICT")
      expect(dup.conflictingPaths).toHaveLength(2)
    }

    const missing = await previewChapterTitleSync("C:/book", { titleMap: { 99: "不存在" } }, vfs.deps)
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.errorCode).toBe("CHAPTER_FILE_NOT_FOUND")
      expect(missing.missingChapters).toEqual([99])
    }

    // Chapter 2 resolved via frontmatter chapter_number, malformed derived JSONs produce warnings without blocking
    const ch2Preview = await previewChapterTitleSync("C:/book", { titleMap: { 2: "通过frontmatter定位的新标题" } }, vfs.deps)
    expect(ch2Preview.ok).toBe(true)
    if (ch2Preview.ok) {
      expect(ch2Preview.warnings).toHaveLength(5)
    }
  })

  it("covers BOM/CRLF/empty-frontmatter, legacy chapter-summaries.json, table/ch-N refs, unchanged files, errors, and token store cap", async () => {
    const bomBody = "BOM正文逐字保留\r\n"
    const vfs = createVirtualBookFs({
      "C:/book/QM/chapters/003-bom.md": `\uFEFF---\r\n\r\n---\r\n${bomBody}`,
      "C:/book/QM/chapters/004-bom-nofm.md": `\uFEFF无frontmatter正文\n`,
      "C:/book/QM/chapters/005-same.md": "---\ntitle: 已是最新标题\n---\n正文5",
      "C:/book/QM/chapters/misc.md": "无章号说明文件",
      "C:/book/QM/overview.md": "| 3 | 旧三 |\n- ch-3 旧三\n",
      "C:/book/.novel/chapter-summaries.json": JSON.stringify({
        entries: [
          { chapter: 3, title: "旧三", happened: "旧三事件" },
          { chapter: 99, title: "他章", happened: "不变" },
        ],
        lastUpdated: "2026-12-01",
      }),
      "C:/book/.novel/outline-model.json": JSON.stringify({
        schemaVersion: 2,
        volumes: [{ number: 1, chapters: [{ chapter: 5, title: "已是最新标题" }] }],
      }),
      "C:/book/.novel/timeline.json": JSON.stringify({
        version: 1,
        entries: [{ chapterNumber: 5, event: "无匹配旧标题" }],
      }),
      "C:/book/.novel/chapter-ingest-output/005.output.json": JSON.stringify({
        snapshotWikiFields: { chapterNumber: 5, title: "已是最新标题" },
        searchIndexText: { title: "已是最新标题" },
        wikiUpdatePatch: {
          entries: [
            { entryType: "character", entryId: "character:A", title: "A" },
            { entryType: "chapter", entryId: "chapter:5", title: "已是最新标题", fields: { chapterNumber: 5, title: "已是最新标题" } },
          ],
        },
      }),
      "C:/book/.novel/chapter-ingest-output/005.search-index.json": JSON.stringify({ title: "已是最新标题" }),
      "C:/book/.novel/chapter-ingest-output/005.vector-index.json": JSON.stringify({ chunks: [] }),
    })

    // Default clock deps (no nowMs/nowIso) + unchanged chapter 5 + BOM chapters 3 & 4
    const noClockDeps: ChapterTitleSyncFsDeps = {
      readFile: vfs.deps.readFile,
      writeFileAtomic: vfs.deps.writeFileAtomic,
      fileExists: vfs.deps.fileExists,
      listDirectory: vfs.deps.listDirectory,
    }
    const preview = await previewChapterTitleSync(
      "C:/book",
      { titleMap: { 3: "新三标题", 4: "新四标题", 5: "已是最新标题" } },
      noClockDeps,
    )
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.titleChanges[0]?.bodySha256).toBe(sha256HexSync(bomBody))

    // Apply with mismatched key count in expectedFileSha256
    const badCount = await applyChapterTitleSync(
      "C:/book",
      { confirmToken: preview.confirmToken, expectedFileSha256: {} },
      noClockDeps,
    )
    expect(badCount.ok).toBe(false)
    if (!badCount.ok) expect(badCount.errorCode).toBe("CAS_HASH_MISMATCH")

    const applied = await applyChapterTitleSync("C:/book", { confirmToken: preview.confirmToken }, noClockDeps)
    expect(applied.ok).toBe(true)
    expect(vfs.files.get("C:/book/QM/chapters/003-bom.md")?.startsWith("\uFEFF---\r\ntitle: 新三标题\r\n---\r\n")).toBe(true)
    expect(vfs.files.get("C:/book/QM/chapters/003-bom.md")?.endsWith(bomBody)).toBe(true)
    expect(vfs.files.get("C:/book/QM/chapters/004-bom-nofm.md")?.startsWith("\uFEFF---\ntitle: 新四标题\n---\n")).toBe(true)
    expect(JSON.parse(vfs.files.get("C:/book/.novel/chapter-summaries.json")!).entries[0].title).toBe("新三标题")

    // Invalid titleMap keys: non-digit & chapter 0
    const badKey = await previewChapterTitleSync(
      "C:/book",
      { titleMap: { [-1]: "x" } },
      vfs.deps,
    )
    expect(badKey.ok).toBe(false)
    const zeroKey = await previewChapterTitleSync("C:/book", { titleMap: { 0: "x" } }, vfs.deps)
    expect(zeroKey.ok).toBe(false)

    // File vanishes before CAS read in apply
    const pVanish = await previewChapterTitleSync("C:/book", { titleMap: { 5: "改名后消失" } }, vfs.deps)
    expect(pVanish.ok).toBe(true)
    if (pVanish.ok) {
      vfs.files.delete("C:/book/QM/chapters/005-same.md")
      const vanishApply = await applyChapterTitleSync("C:/book", { confirmToken: pVanish.confirmToken }, vfs.deps)
      expect(vanishApply.ok).toBe(false)
      if (!vanishApply.ok) expect(vanishApply.errorCode).toBe("CAS_HASH_MISMATCH")
    }

    // Token eviction (>64 tokens)
    vfs.files.set("C:/book/QM/chapters/005-same.md", "---\ntitle: 基线\n---\n正文5")
    for (let i = 0; i < 66; i += 1) {
      const p = await previewChapterTitleSync("C:/book", { titleMap: { 5: `标题${i}` } }, vfs.deps)
      expect(p.ok).toBe(true)
    }

    // Non-ENOENT errors propagate from listDirectory & readFile
    const nonEnoentList: ChapterTitleSyncFsDeps = {
      ...vfs.deps,
      listDirectory: vi.fn(async () => {
        throw new Error("EACCES: forbidden")
      }),
    }
    await expect(previewChapterTitleSync("C:/book", { titleMap: { 5: "x" } }, nonEnoentList)).rejects.toThrow("EACCES")

    // Additional edge cases: frontmatter without numeric chapter, ENOENT race in readOptionalFile,
    // non-ENOENT in readOptionalFile, dir entry & other-chapter files in ingest-output, invalid JSON shapes
    const edgeFs = createVirtualBookFs({
      "C:/book/QM/chapters/note.md": "---\ntitle: 非章节备注\nchapter: 0\n---\n备注",
      "C:/book/QM/chapters/006.md": "---\ntitle: 旧六\n---\n正文6",
      "C:/book/QM/outlines/vol-02.md": "无相关标题行\n",
      "C:/book/.novel/outline-model.json": JSON.stringify({ volumes: ["bad", { chapters: ["bad", { chapter: 99 }] }] }),
      "C:/book/.novel/summaries-store.json": JSON.stringify({ entries: ["bad"] }),
      "C:/book/.novel/timeline.json": JSON.stringify({ entries: ["bad"] }),
      "C:/book/.novel/chapter-ingest-output/009.output.json": JSON.stringify({}),
      "C:/book/.novel/chapter-ingest-output/006.output.json": "[]",
      "C:/book/.novel/chapter-ingest-output/006.search-index.json": "[]",
    })
    const baseList = edgeFs.deps.listDirectory!
    const edgeDeps: ChapterTitleSyncFsDeps = {
      ...edgeFs.deps,
      listDirectory: vi.fn(async (dir: string) => {
        if (dir.endsWith("chapter-ingest-output")) {
          const items = await baseList(dir)
          return [{ name: "subdir", path: `${dir}/subdir`, is_dir: true }, ...items]
        }
        return baseList(dir)
      }),
      fileExists: vi.fn(async (p: string) => p.endsWith("QM/overview.md") || edgeFs.files.has(p.replace(/\\/g, "/"))),
    }
    const edgePreview = await previewChapterTitleSync("C:/book", { titleMap: { 6: "新六" } }, edgeDeps)
    expect(edgePreview.ok).toBe(true)
    if (edgePreview.ok) {
      expect(edgePreview.warnings.length).toBeGreaterThanOrEqual(2)
    }

    // Non-ENOENT error in readOptionalFile & planIngestMetadataSync propagates
    const readErrDeps: ChapterTitleSyncFsDeps = {
      ...edgeFs.deps,
      fileExists: vi.fn(async (p: string) => p.endsWith("QM/overview.md") || edgeFs.files.has(p.replace(/\\/g, "/"))),
      readFile: vi.fn(async (p: string) => {
        if (p.endsWith("QM/overview.md")) throw new Error("EIO: overview unreadable")
        return edgeFs.deps.readFile!(p)
      }),
    }
    await expect(previewChapterTitleSync("C:/book", { titleMap: { 6: "新六" } }, readErrDeps)).rejects.toThrow("EIO")

    const ingestErrDeps: ChapterTitleSyncFsDeps = {
      ...edgeFs.deps,
      listDirectory: vi.fn(async (dir: string) => {
        if (dir.endsWith("chapter-ingest-output")) throw new Error("EIO: ingest dir broken")
        return baseList(dir)
      }),
    }
    await expect(previewChapterTitleSync("C:/book", { titleMap: { 6: "新六" } }, ingestErrDeps)).rejects.toThrow("EIO")
  })
})
