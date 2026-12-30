// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { createHash } from "node:crypto"
import { deflateRawSync } from "node:zlib"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { IngestResult } from "./chapter-ingest"
import { normalizeChapterSnapshot } from "./chapter-snapshot-normalize"

const fsMocks = vi.hoisted(() => ({
  createDirectory: vi.fn(),
  fileExists: vi.fn(),
  listDirectory: vi.fn(),
  readFile: vi.fn(),
  readFileAsBase64: vi.fn(),
  writeFile: vi.fn(),
  writeFileAtomic: vi.fn(),
}))

const canonBackfillMocks = vi.hoisted(() => ({
  activateCanonDualMigration: vi.fn(async () => ({ activated: true, reason: "activated" })),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: fsMocks.createDirectory,
    fileExists: fsMocks.fileExists,
    listDirectory: fsMocks.listDirectory,
    readFile: fsMocks.readFile,
    readFileAsBase64: fsMocks.readFileAsBase64,
    writeFile: fsMocks.writeFile,
    writeFileAtomic: fsMocks.writeFileAtomic,
  }
})

vi.mock("../canon/canon-backfill", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/canon-backfill")>()
  return {
    ...actual,
    activateCanonDualMigration: canonBackfillMocks.activateCanonDualMigration,
  }
})

import {
  buildImportFingerprint,
  extractEpubTextFromBytes,
  extractPlainTextFromHtml,
  importChapterFiles,
  importWholeTxtNovel,
  previewWholeTxtChapters,
  readNormalizedImportSource,
  runImportedChapterMemoryExtraction,
} from "./chapter-import"

type IngestChapterDependency = Parameters<typeof runImportedChapterMemoryExtraction>[0]["ingestChapter"]

interface SyntheticZipEntry {
  name: string
  data: Uint8Array
  compression?: number
  declaredUncompressedSize?: number
  corruptLocalHeader?: boolean
  corruptCdMagic?: boolean
}

function buildSyntheticZip(
  entries: SyntheticZipEntry[],
  options: { overrideEntryCount?: number } = {},
): Uint8Array {
  const encoder = new TextEncoder()
  const parts: Uint8Array[] = []
  const cdRecords: Array<{
    nameBytes: Uint8Array
    compression: number
    compressedSize: number
    uncompressedSize: number
    localHeaderOffset: number
    corruptCdMagic: boolean
  }> = []

  let offset = 0
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const compression = entry.compression ?? 0
    const payload = compression === 8 ? new Uint8Array(deflateRawSync(entry.data)) : entry.data
    const lfh = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(lfh.buffer)
    lv.setUint32(0, entry.corruptLocalHeader ? 0xdeadbeef : 0x04034b50, true)
    lv.setUint16(8, compression, true)
    lv.setUint32(18, payload.length, true)
    lv.setUint32(22, entry.declaredUncompressedSize ?? entry.data.length, true)
    lv.setUint16(26, nameBytes.length, true)
    lv.setUint16(28, 0, true)
    lfh.set(nameBytes, 30)

    parts.push(lfh, payload)
    cdRecords.push({
      nameBytes,
      compression,
      compressedSize: payload.length,
      uncompressedSize: entry.declaredUncompressedSize ?? entry.data.length,
      localHeaderOffset: offset,
      corruptCdMagic: entry.corruptCdMagic === true,
    })
    offset += lfh.length + payload.length
  }

  const cdOffset = offset
  let cdSize = 0
  for (const rec of cdRecords) {
    const cdf = new Uint8Array(46 + rec.nameBytes.length)
    const cv = new DataView(cdf.buffer)
    cv.setUint32(0, rec.corruptCdMagic ? 0xbad00000 : 0x02014b50, true)
    cv.setUint16(10, rec.compression, true)
    cv.setUint32(20, rec.compressedSize, true)
    cv.setUint32(24, rec.uncompressedSize, true)
    cv.setUint16(28, rec.nameBytes.length, true)
    cv.setUint32(42, rec.localHeaderOffset, true)
    cdf.set(rec.nameBytes, 46)
    parts.push(cdf)
    cdSize += cdf.length
  }

  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  const count = options.overrideEntryCount ?? cdRecords.length
  ev.setUint16(8, count, true)
  ev.setUint16(10, count, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, cdOffset, true)
  parts.push(eocd)

  const totalLen = parts.reduce((sum, p) => sum + p.length, 0)
  const out = new Uint8Array(totalLen)
  let cursor = 0
  for (const p of parts) {
    out.set(p, cursor)
    cursor += p.length
  }
  return out
}

const PROJ = "E:/NovelCoverage"

beforeEach(() => {
  vi.clearAllMocks()
  fsMocks.createDirectory.mockResolvedValue(undefined)
  fsMocks.fileExists.mockResolvedValue(false)
  fsMocks.listDirectory.mockResolvedValue([])
  fsMocks.readFile.mockResolvedValue("")
  fsMocks.readFileAsBase64.mockResolvedValue({ base64: "" })
  fsMocks.writeFile.mockResolvedValue(undefined)
  fsMocks.writeFileAtomic.mockResolvedValue(undefined)
  canonBackfillMocks.activateCanonDualMigration.mockResolvedValue({
    activated: true,
    reason: "activated",
  })
})

describe("chapter-import coverage", () => {
  it("extractPlainTextFromHtml 覆盖空串、块标签、换行与合法/越界 HTML 实体解码", () => {
    expect(extractPlainTextFromHtml("")).toBe("")
    const html = [
      "<!-- hidden comment -->",
      "<script>alert(1)</script><style>.x{}</style><noscript>skip</noscript>",
      "<h1>第一章&nbsp;风起&#x3000;&#65;&#x110000;&#9999999;&unknownEntity;&amp;&lt;&gt;&quot;&apos;&mdash;&ndash;&hellip;&ldquo;hi&rdquo;&lsquo;q&rsquo;&copy;</h1>",
      "<p>第一行<br/>第二行</p><hr><div>第三行</div>",
    ].join("")
    const plain = extractPlainTextFromHtml(html)
    expect(plain).toContain("A&#x110000;&#9999999;&unknownEntity;&<>\"'—–…“hi”‘q’©")
    expect(plain).toContain("第一行\n第二行\n\n第三行")
  })

  it("extractEpubTextFromBytes 覆盖 deflate-raw 解压、相对路径 .. 与无 container 回退，以及全部 ZIP 异常分支", async () => {
    const enc = new TextEncoder()
    const epubZip = buildSyntheticZip([
      {
        name: "META-INF/container.xml",
        compression: 8,
        data: enc.encode('<container><rootfiles><rootfile full-path="OEBPS/sub/content.opf"/></rootfiles></container>'),
      },
      {
        name: "OEBPS/sub/content.opf",
        compression: 0,
        data: enc.encode(
          '<package><manifest><item id="c1" href="../text/ch1.xhtml#frag"/><item id="miss" href="./missing.xhtml"/></manifest><spine><itemref idref="c1"/><itemref idref="miss"/></spine></package>',
        ),
      },
      {
        name: "OEBPS/text/ch1.xhtml",
        compression: 8,
        data: enc.encode("<p>第1章 从压缩包读取成功。</p>"),
      },
    ])
    const extracted = await extractEpubTextFromBytes(epubZip)
    expect(extracted).toBe("第1章 从压缩包读取成功。")

    const fallbackZip = buildSyntheticZip([
      { name: "META-INF/ignore.html", data: enc.encode("<p>ignored</p>") },
      { name: "b.xhtml", data: enc.encode("<p>B页</p>") },
      { name: "a.htm", data: enc.encode("<p>A页</p>") },
    ])
    expect(await extractEpubTextFromBytes(fallbackZip)).toBe("A页\fB页")

    await expect(extractEpubTextFromBytes(new Uint8Array([1, 2, 3]))).rejects.toThrow("缺少 EOCD")
    await expect(
      extractEpubTextFromBytes(buildSyntheticZip([], { overrideEntryCount: 5000 })),
    ).rejects.toThrow("超出安全上限 4096")
    await expect(
      extractEpubTextFromBytes(buildSyntheticZip([{ name: "a.txt", data: enc.encode("x"), corruptCdMagic: true }])),
    ).rejects.toThrow("Central Directory 条目损坏")
    await expect(
      extractEpubTextFromBytes(
        buildSyntheticZip([
          { name: "big.txt", data: enc.encode("x"), declaredUncompressedSize: 256 * 1024 * 1024 + 1 },
        ]),
      ),
    ).rejects.toThrow("超出安全上限")
    await expect(
      extractEpubTextFromBytes(
        buildSyntheticZip([
          { name: "META-INF/container.xml", data: enc.encode('<rootfile full-path="bad.opf"/>') },
          { name: "bad.opf", data: enc.encode("x"), corruptLocalHeader: true },
        ]),
      ),
    ).rejects.toThrow("本地头损坏")
    await expect(
      extractEpubTextFromBytes(
        buildSyntheticZip([
          { name: "ch1.html", compression: 99, data: enc.encode("x") },
        ]),
      ),
    ).rejects.toThrow("不支持的 EPUB 压缩方式 (99)")
  })

  it("readNormalizedImportSource 与 importChapterFiles 覆盖 base64 epub、指纹命中、标题回退与读错容错", async () => {
    const enc = new TextEncoder()
    const simpleEpub = buildSyntheticZip([
      { name: "c1.xhtml", data: enc.encode("<p>第1章 标题\n正文内容足够作为测试段落。</p>") },
    ])
    const base64 = Buffer.from(simpleEpub).toString("base64")
    fsMocks.readFileAsBase64.mockResolvedValueOnce({ base64 })

    const fromBase64 = await readNormalizedImportSource("E:/in/book.epub")
    expect(fromBase64.rawText).toContain("第1章 标题")

    const fromRawEpub = await readNormalizedImportSource("E:/in/book.epub", { rawText: "直接文本" })
    expect(fromRawEpub.rawText).toBe("直接文本")

    const fromHtml = await readNormalizedImportSource("E:/in/ch.html", { rawText: "<p>HTML提取</p>" })
    expect(fromHtml.gate.cleanedText).toContain("HTML提取")

    const noExt = await readNormalizedImportSource("E:/in/README", { rawText: "无后缀文本" })
    expect(noExt.rawText).toBe("无后缀文本")

    fsMocks.createDirectory.mockRejectedValueOnce(new Error("mkdir ignore"))
    const bodyForHit = "第一章 雾港夜色\n林澈走入暗巷，石阶幽深潮湿，夜风微凉。"
    const fp = buildImportFingerprint("E:/src/第1章.txt", bodyForHit)
    fsMocks.fileExists.mockImplementation(async (p: string) =>
      p === `${PROJ}/wiki/chapters/chapter-001-雾港夜色.md` || p === `${PROJ}/wiki/chapters/chapter-001.md`,
    )
    fsMocks.readFileAsBase64.mockImplementation(async (p: string) => {
      if (p === "E:/src/bad.txt") throw new Error("read base64 fail")
      return { base64: "" }
    })
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p === "E:/src/第1章.txt") return bodyForHit
      if (p === "E:/src/bad.txt") throw new Error("read fail")
      if (p === `${PROJ}/wiki/chapters/chapter-001-雾港夜色.md` || p === `${PROJ}/wiki/chapters/chapter-001.md`) {
        return `---\nimport_source_fingerprint: "${fp}"\n---\nold`
      }
      if (p === "E:/src/第2章.md") {
        return "---\ntitle: 第2章 正文找回标题\n---\n# 第2章 正文找回标题\n正文内容展开描写，夜雾笼罩长街。"
      }
      return ""
    })

    const imported = await importChapterFiles(
      PROJ,
      ["E:/src/第1章.txt", "E:/src/第2章.md", "E:/src/bad.txt"],
      { finalForMemoryExtraction: false },
    )
    expect(imported).toHaveLength(2)
    expect(imported[0]?.path).toContain(`${PROJ}/wiki/chapters/chapter-001`)
    expect(imported[1]?.title).toContain("第2章")
  })

  it("previewWholeTxtChapters 与 importWholeTxtNovel 覆盖空拆章/警告/取消/三大冲突策略/写失败", async () => {
    const emptyPreview = await previewWholeTxtChapters("E:/in/empty.txt", { rawText: "纯随笔没有章节标记。" })
    expect(emptyPreview.chapters).toEqual([])
    expect(emptyPreview.warnings.some((w) => w.includes("未识别到章节标题"))).toBe(true)

    const dupAndMissing = await previewWholeTxtChapters("E:/in/warn.txt", {
      rawText: [
        "第1章 首章",
        "某网站版权水印请支持正版\n".repeat(4) + "正文第一段推进情节。",
        "第1章 重号章",
        "某网站版权水印请支持正版\n".repeat(4) + "正文第二段展开对话。",
      ].join("\n\n"),
    })
    expect(dupAndMissing.warnings.some((w) => w.includes("重复章号"))).toBe(true)

    const emptyImport = await importWholeTxtNovel(PROJ, "E:/in/empty.txt", { rawText: "无标题文本" })
    expect(emptyImport.detectedCount).toBe(0)

    const ac = new AbortController()
    ac.abort()
    const abortedRes = await importWholeTxtNovel(PROJ, "E:/in/a.txt", {
      rawText: "第1章 首章\n正文A\n\n第2章 次章\n正文B",
      signal: ac.signal,
    })
    expect(abortedRes.warnings).toContain("整本导入已取消")

    fsMocks.createDirectory.mockRejectedValueOnce(new Error("mkdir warn"))
    fsMocks.listDirectory.mockRejectedValueOnce(new Error("no dir"))
    const progressCalls: Array<[number, number]> = []
    const appendRes = await importWholeTxtNovel(PROJ, "E:/in/a.txt", {
      rawText: "第1章 首章\n正文内容一。\n\n第3章 跳跃\n正文内容二。",
      conflictStrategy: "append-after-max",
      startChapterNumber: 2,
      onProgress: (done, total) => progressCalls.push([done, total]),
    })
    expect(appendRes.imported.map((c) => c.chapterNumber)).toEqual([2, 3])
    expect(appendRes.remappedCount).toBe(1)
    expect(progressCalls).toEqual([[1, 2], [2, 2]])

    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "chapter-001.md", path: `${PROJ}/wiki/chapters/chapter-001.md`, is_dir: false },
      { name: "broken.md", path: `${PROJ}/wiki/chapters/broken.md`, is_dir: false },
    ])
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("chapter-001.md")) return "---\nchapter_number: 1\n---\n已存在"
      throw new Error("stat fail")
    })
    fsMocks.writeFileAtomic
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("disk full"))
    const keepRes = await importWholeTxtNovel(PROJ, "E:/in/b.txt", {
      rawText: "第1章 冲突章\n正文1。\n\n第2章 可写章\n正文2。\n\n第3章 写盘失败\n正文3。",
      conflictStrategy: "keep-detected",
    })
    expect(keepRes.skippedCount).toBe(2)
    expect(keepRes.imported.map((c) => c.chapterNumber)).toEqual([2])
    expect(keepRes.warnings.some((w) => w.includes("跳过冲突章号"))).toBe(true)
    expect(keepRes.warnings.some((w) => w.includes("写入失败：disk full"))).toBe(true)
  })

  it("runImportedChapterMemoryExtraction 覆盖 pre-abort、cancelled、ok/pending/partial/failed/throw 与激活失败容错", async () => {
    const ac = new AbortController()
    ac.abort()
    const preAborted = await runImportedChapterMemoryExtraction({
      projectPath: PROJ,
      chapterPaths: [`${PROJ}/wiki/chapters/chapter-001.md`],
      signal: ac.signal,
      ingestChapter: vi.fn(),
    })
    expect(preAborted.cancelled).toBe(true)

    const cancelMid = new AbortController()
    const paths = [
      `${PROJ}/wiki/chapters/chapter-001.md`,
      `${PROJ}/wiki/chapters/chapter-002.md`,
      `${PROJ}/wiki/chapters/chapter-003.md`,
      `${PROJ}/wiki/chapters/chapter-004.md`,
      `${PROJ}/wiki/chapters/chapter-005.md`,
      `${PROJ}/wiki/chapters/chapter-006.md`,
    ]
    const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex")
    const ch1Path = `${PROJ}/wiki/chapters/chapter-001.md`
    const ch1Body = "Chapter 1 ok body."
    const ch1Source = `---\ntype: chapter\nchapter_number: 1\nchapter_status: final\n---\n${ch1Body}`
    const ch1Extraction = { chapterNumber: 1, snapshotId: "chapter-1-r1", revision: 1, isHistorical: false }
    const ch1Projected = { ...ch1Extraction, snapshotId: "chapter-1-r2", revision: 2, supersedes: ch1Extraction.snapshotId }
    const ch1Archive = JSON.stringify({ ...ch1Extraction, isHistorical: true }, null, 2)
    const ch1Current = JSON.stringify(ch1Projected, null, 2)
    const ch1HistPath = `${PROJ}/.novel/snapshots/history/001/extraction.snapshot.json`
    const ch1CurrPath = `${PROJ}/.novel/snapshots/001.snapshot.json`

    const makeResult = (ch: number, ok: boolean): IngestResult => ({
      snapshot: normalizeChapterSnapshot(
        ch === 1
          ? ch1Extraction
          : {
              chapterNumber: ch,
              snapshotId: `chapter-${ch}-r1`,
              revision: 1,
              isHistorical: false,
            },
      ),
      receipt: {
        readPath: paths[ch - 1] ?? "",
        chapterNumber: ch,
        contentSha256: ch === 1 ? sha256(ch1Source) : "0".repeat(64),
        bodySha256: ch === 1 ? sha256(ch1Body) : "1".repeat(64),
        snapshotIdAtExtractionCommit: `chapter-${ch}-r1`,
        snapshotRevisionAtExtractionCommit: 1,
        snapshotJsonSha256AtExtractionCommit: ch === 1 ? sha256(JSON.stringify(ch1Extraction, null, 2)) : "2".repeat(64),
        canonOutcome: { status: ok ? "skipped" : "failed", reason: ok ? "no_facts" : "boom" },
        warnings: [],
      } as unknown as IngestResult["receipt"],
      projectionReceipt: ch === 1
        ? {
            extractionHistoryPath: ch1HistPath,
            snapshotId: ch1Projected.snapshotId,
            revision: ch1Projected.revision,
            snapshotJsonSha256: sha256(ch1Current),
          }
        : undefined,
      ledgerSaveFailed: false,
      factsStoreFailed: false,
      failedProjections: [],
      pendingProjections: [],
      committedProjections: ok ? ["sync_snapshot_to_memory"] : [],
      canonOutcome: { status: ok ? "skipped" : "failed", reason: ok ? "no_facts" : "boom" },
      warnings: [],
      ...(ok ? {} : { failReason: "canon sync err" }),
    } as unknown as IngestResult)

    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p === ch1Path) return ch1Source
      if (p === ch1HistPath) return ch1Archive
      if (p === ch1CurrPath) return ch1Current
      if (p.endsWith("projection-status.json")) {
        return JSON.stringify({
          schemaVersion: "2",
          chapters: {
            "1": { sync_snapshot_to_memory: { projection: "sync_snapshot_to_memory", category: "fold_rebuildable", status: "committed", updated_at: "2026-01-01T00:00:00Z", last_error: "" } },
          },
        })
      }
      return ""
    })
    fsMocks.fileExists.mockResolvedValue(true)

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    canonBackfillMocks.activateCanonDualMigration.mockRejectedValueOnce(new Error("activate warn"))

    const ingestChapter: IngestChapterDependency = vi.fn(async (_pp, chapterPath) => {
      if (chapterPath.endsWith("001.md")) return makeResult(1, true)
      if (chapterPath.endsWith("002.md")) return { ...makeResult(2, false), committedProjections: ["sync_snapshot_to_memory"], pendingProjections: ["vector"], projectionReceipt: { revision: 2 }, canonOutcome: { status: "skipped", reason: "no_facts" }, failReason: "pending" } as unknown as IngestResult
      if (chapterPath.endsWith("003.md")) return { ...makeResult(3, false), committedProjections: ["sync_snapshot_to_memory"], projectionReceipt: { revision: 2 }, receipt: { snapshotRevisionAtExtractionCommit: 1, chapterNumber: 3 }, failReason: "partial" } as unknown as IngestResult
      if (chapterPath.endsWith("004.md")) return { ...makeResult(4, false), failReason: "failed" } as unknown as IngestResult
      if (chapterPath.endsWith("005.md")) return { snapshot: undefined, receipt: undefined, warnings: [], failReason: "no snapshot" } as unknown as IngestResult
      throw new Error("ingest exception")
    })

    const summary = await runImportedChapterMemoryExtraction({
      projectPath: PROJ,
      chapterPaths: paths,
      ingestChapter,
    })
    expect(summary.completed).toBe(1)
    expect(summary.pending).toBe(1)
    expect(summary.partial).toBe(1)
    expect(summary.failed).toBe(3)
    expect(summary.errors).toHaveLength(3)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/\[chapter-import\].*"error":"activate warn"/))
    warnSpy.mockRestore()

    const ingestCancel: IngestChapterDependency = vi.fn(async () => {
      cancelMid.abort()
      return { snapshot: undefined, receipt: undefined, warnings: [], failReason: "cancelled" } as unknown as IngestResult
    })
    const cancelledMidRes = await runImportedChapterMemoryExtraction({
      projectPath: PROJ,
      chapterPaths: paths.slice(0, 2),
      signal: cancelMid.signal,
      ingestChapter: ingestCancel,
    })
    expect(cancelledMidRes.cancelled).toBe(true)
  })

  it("覆盖 EPUB 子目录相对路径/锚点与单引号属性、空页跳过、无扩展名读取及整本拆章去页眉/缺章号/重复章号分支", async () => {
    const enc = new TextEncoder()
    const epubZip = buildSyntheticZip([
      { name: "mimetype", data: enc.encode("application/epub+zip") },
      {
        name: "META-INF/container.xml",
        data: enc.encode("<container><rootfiles><rootfile full-path='OEBPS/content.opf'/></rootfiles></container>"),
      },
      {
        name: "OEBPS/content.opf",
        data: enc.encode(
          "<package><manifest><item id='c1' href='text/ch1.xhtml#frag'/><item id='c2' href='text/empty.xhtml'/></manifest><spine><itemref idref='c1'/><itemref idref='c2'/><itemref idref='missing'/></spine></package>",
        ),
      },
      {
        name: "OEBPS/text/ch1.xhtml",
        data: enc.encode("<html><body><p>第一章 相对路径章节。</p></body></html>"),
      },
      {
        name: "OEBPS/text/empty.xhtml",
        data: enc.encode("<html><body>   </body></html>"),
      },
    ])
    const withTailComment = new Uint8Array(epubZip.length + 4)
    withTailComment.set(epubZip)
    const ev = new DataView(withTailComment.buffer)
    ev.setUint16(epubZip.length - 2, 4, true)
    const extracted = await extractEpubTextFromBytes(withTailComment)
    expect(extracted).toContain("第一章 相对路径章节。")

    fsMocks.readFile.mockResolvedValueOnce("plain readme content")
    const noExt = await readNormalizedImportSource("E:/in/README")
    expect(noExt.rawText).toBe("plain readme content")

    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "existing-two.md", path: `${PROJ}/wiki/chapters/existing-two.md`, is_dir: false },
    ])
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("existing-two.md")) return "---\nchapter_number: 2\n---\n已有第二章。"
      return ""
    })
    const repeatedTxt = [
      "连载站顶栏",
      "楔子 引言部分",
      "引子内容第一段，描写背景与人物出场。" + "铺陈情节。".repeat(30),
      "连载站底栏",
      "连载站顶栏",
      "第1章 初遇风波",
      "正文一展开冲突。" + "描写细节。".repeat(30),
      "连载站底栏",
      "连载站顶栏",
      "第1章 同号冲突章",
      "正文二继续推进。" + "继续推进。".repeat(30),
      "连载站底栏",
      "连载站顶栏",
      "第2章 第三段落",
      "正文三迎来转折。" + "转折情节。".repeat(30),
      "连载站底栏",
    ].join("\n")
    const dupRes = await importWholeTxtNovel(PROJ, "E:/in/dup-head.txt", {
      rawText: repeatedTxt,
      conflictStrategy: "auto-offset",
    })
    expect(dupRes.imported.length).toBeGreaterThanOrEqual(3)
    expect(dupRes.warnings.some((w) => w.includes("页眉") || w.includes("重排") || w.includes("自动"))).toBe(true)

    fsMocks.readFile.mockResolvedValueOnce("")
    const noFrontTitle = await importChapterFiles(PROJ, ["E:/in/第3章.md"], {
      finalForMemoryExtraction: false,
    })
    expect(noFrontTitle).toHaveLength(1)
  })
})

describe("chapter-import (Wave 30 branch coverage)", () => {
  it("extractEpubTextFromBytes 覆盖单引号 XML 属性、缺失 attr/rootfile、缺少 DecompressionStream 与解压体积超限", async () => {
    const enc = new TextEncoder()

    // 单引号属性 + 缺失 href 的 item + 缺失 idref 的 itemref
    const singleQuoteEpub = buildSyntheticZip([
      {
        name: "META-INF/container.xml",
        data: enc.encode("<container><rootfiles><rootfile full-path='OEBPS/content.opf'/></rootfiles></container>"),
      },
      {
        name: "OEBPS/content.opf",
        data: enc.encode(
          "<package><manifest><item id='c1' href='ch1.xhtml'/><item id='nohref'/></manifest><spine><itemref/><itemref idref='c1'/></spine></package>",
        ),
      },
      {
        name: "OEBPS/ch1.xhtml",
        data: enc.encode("<p>单引号属性提取成功</p>"),
      },
    ])
    expect(await extractEpubTextFromBytes(singleQuoteEpub)).toBe("单引号属性提取成功")

    // container.xml 缺少 <rootfile> 标签 -> rootTag 回退 "" 并走 fallback 扫描
    const noRootfileEpub = buildSyntheticZip([
      { name: "META-INF/container.xml", data: enc.encode("<container/>") },
      { name: "fallback.xhtml", data: enc.encode("<p>无rootfile回退</p>") },
    ])
    expect(await extractEpubTextFromBytes(noRootfileEpub)).toBe("无rootfile回退")

    // deflate-raw 在缺少 DecompressionStream 时抛错 (L517)
    const deflatedZip = buildSyntheticZip([
      { name: "c1.xhtml", compression: 8, data: enc.encode("<p>压缩页</p>") },
    ])
    const origDecomp = globalThis.DecompressionStream
    Object.defineProperty(globalThis, "DecompressionStream", {
      value: undefined,
      configurable: true,
      writable: true,
    })
    try {
      await expect(extractEpubTextFromBytes(deflatedZip)).rejects.toThrow("不支持 deflate-raw 解压")
    } finally {
      Object.defineProperty(globalThis, "DecompressionStream", {
        value: origDecomp,
        configurable: true,
        writable: true,
      })
    }

    // 流式解压后实际体积超出单条目/总预算上限 (#125 getReader 流式上限守卫)
    class OversizedDecompressionStreamMock {
      readable: ReadableStream<Uint8Array>
      writable: WritableStream<Uint8Array>
      constructor() {
        const chunk = new Uint8Array(1024 * 1024)
        this.writable = new WritableStream({ write() {} })
        this.readable = new ReadableStream({
          pull(controller) {
            controller.enqueue(chunk)
          },
        })
      }
    }
    Object.defineProperty(globalThis, "DecompressionStream", {
      value: OversizedDecompressionStreamMock,
      configurable: true,
      writable: true,
    })
    try {
      await expect(extractEpubTextFromBytes(deflatedZip)).rejects.toThrow("实际解压体积超限")
    } finally {
      Object.defineProperty(globalThis, "DecompressionStream", {
        value: origDecomp,
        configurable: true,
        writable: true,
      })
    }
  })

  it("previewWholeTxtChapters 与 importWholeTxtNovel 覆盖跨页页眉清理、diagnosisMessage、无数字章号、无副标题与无 frontmatter 既有章", async () => {
    // 1) chapters.length === 0 且含 diagnosisMessage (全空/乱码扫描件触发质量门诊断)
    const emptyDiag = await previewWholeTxtChapters("E:/in/scan.txt", {
      rawText: "   \uFFFD\uFFFD\uFFFD\uFFFD\uFFFD   ",
    })
    expect(emptyDiag.chapters).toEqual([])
    expect(emptyDiag.warnings.length).toBeGreaterThanOrEqual(2)

    // 2) \f 分页重复页眉触发 headerFooterRemovedCount > 0 + 第0章(detectedChapterNumber=null) + 纯 "第1章"(无副标题)
    const multiPageTxt = [
      "统一跨页页眉文字\n第0章 引子\n引子正文内容展开，雾港夜雨连绵不断，长街寂静无声。",
      "统一跨页页眉文字\n第1章\n第一章正文没有副标题，林澈独自推开旧仓库的铁门。",
      "统一跨页页眉文字\n第2章 尾声前夜\n第二章正文继续推进线索，铜铃在风中轻响。",
      "统一跨页页眉文字\n第3章 归途\n第三章段落补充说明，全书暂时告一段落。",
    ].join("\f")

    const preview = await previewWholeTxtChapters("E:/in/pages.txt", { rawText: multiPageTxt })
    expect(preview.qualityReport?.headerFooterRemovedCount).toBeGreaterThan(0)
    expect(preview.warnings.some((w) => w.includes("跨页重复页眉"))).toBe(true)
    expect(preview.warnings.some((w) => w.includes("未能解析出数字章号"))).toBe(true)

    // 3) 既有章节目录含无 frontmatter 的 .md 文件 (L705 fm === null) 及降序章号 (L723 false)
    fsMocks.listDirectory.mockResolvedValueOnce([
      { name: "chapter-010.md", path: `${PROJ}/wiki/chapters/chapter-010.md`, is_dir: false },
      { name: "chapter-005.md", path: `${PROJ}/wiki/chapters/chapter-005.md`, is_dir: false },
    ])
    fsMocks.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith("chapter-005.md")) return "纯正文没有 frontmatter 的旧章。"
      if (p.endsWith("chapter-010.md")) return "---\nchapter_number: 10\n---\n第十章。"
      return ""
    })
    const imp = await importWholeTxtNovel(PROJ, "E:/in/pages.txt", {
      rawText: multiPageTxt,
      conflictStrategy: "auto-offset",
    })
    expect(imp.imported.some((c) => /^第\d+章$/.test(c.title))).toBe(true)
    expect(imp.warnings.some((w) => w.includes("跨页重复页眉"))).toBe(true)

    // 4) importWholeTxtNovel 无章节标题且无 diagnosisMessage (L805 false)
    const noChImp = await importWholeTxtNovel(PROJ, "E:/in/essay.txt", {
      rawText: "纯随笔段落，包含足够正常中文正文但没有任何章节标题标记，用于覆盖空拆章路径。",
    })
    expect(noChImp.detectedCount).toBe(0)
    expect(noChImp.warnings.some((w) => w.includes("未识别到可导入的章节标题"))).toBe(true)
  })

  it("DEF-W2-074: archive-limits.json 与 Rust/Base64 共享统一解压上限并校验累计与单条目预算", async () => {
    const { ARCHIVE_LIMITS } = await import("./chapter-import")
    expect(ARCHIVE_LIMITS).toEqual({
      maxBase64FileBytes: 128 * 1024 * 1024,
      maxArchiveInputBytes: 128 * 1024 * 1024,
      maxArchiveUncompressedBytes: 256 * 1024 * 1024,
      maxArchiveTextEntryBytes: 32 * 1024 * 1024,
      maxArchiveEntryCount: 4096,
    })

    // 70 MiB declared size is now permitted by the unified 256 MiB limit (previously rejected at 64 MiB).
    const enc = new TextEncoder()
    const allowedMidZip = buildSyntheticZip([
      { name: "ch1.xhtml", data: enc.encode("<p>章节正文</p>"), declaredUncompressedSize: 70 * 1024 * 1024 },
    ])
    expect(await extractEpubTextFromBytes(allowedMidZip)).toBe("章节正文")

    // Single entry > 32 MiB actual decompressed bytes is rejected via streaming getReader() (#125).
    const deflatedZip = buildSyntheticZip([
      { name: "c1.xhtml", compression: 8, data: enc.encode("<p>hello</p>") },
    ])
    const origDecomp2 = globalThis.DecompressionStream
    class OverEntryLimitDecompressionStreamMock {
      readable: ReadableStream<Uint8Array>
      writable: WritableStream<Uint8Array>
      constructor() {
        const chunk = new Uint8Array(1024 * 1024)
        this.writable = new WritableStream({ write() {} })
        this.readable = new ReadableStream({
          pull(controller) {
            controller.enqueue(chunk)
          },
        })
      }
    }
    Object.defineProperty(globalThis, "DecompressionStream", {
      value: OverEntryLimitDecompressionStreamMock,
      configurable: true,
      writable: true,
    })
    try {
      await expect(extractEpubTextFromBytes(deflatedZip)).rejects.toThrow("实际解压体积超限")
    } finally {
      Object.defineProperty(globalThis, "DecompressionStream", {
        value: origDecomp2,
        configurable: true,
        writable: true,
      })
    }
  })
})
