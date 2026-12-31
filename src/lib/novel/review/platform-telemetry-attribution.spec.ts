// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  analyzePlatformTelemetryAttribution,
  importPlatformMetrics,
  loadPlatformMetrics,
  parsePlatformMetrics,
  type PlatformMetricsIoDeps,
} from "./platform-telemetry-attribution"

function createMemoryIo(initialFiles: Record<string, string> = {}): {
  files: Map<string, string>
  dirs: string[]
  deps: PlatformMetricsIoDeps
} {
  const files = new Map<string, string>(Object.entries(initialFiles))
  const dirs: string[] = []
  let tick = 0
  return {
    files,
    dirs,
    deps: {
      readFile: async (path) => {
        const val = files.get(path)
        if (val === undefined) {
          throw new Error(`ENOENT: no such file or directory, open '${path}'`)
        }
        return val
      },
      writeFileAtomic: async (path, contents) => {
        files.set(path, contents)
      },
      createDirectory: async (path) => {
        dirs.push(path)
      },
      now: () => `2026-12-31T00:00:0${tick++}Z`,
    },
  }
}

describe("platform-telemetry-attribution", () => {
  it("parses CSV with Chinese headers, BOM, quoted fields, and normalizes percent / 0..100 / 0..1 rates", () => {
    const csv = [
      "\uFEFF章号,完读率,追读率,段评数,催更数",
      "\"1\",\"82.5%\",80,45,30",
      "2,0.785,0.76,32,20",
      "3,120%,72.0%,18,12",
      "2,79.0%,0.77,40,25",
    ].join("\r\n")

    const parsed = parsePlatformMetrics(csv)
    expect(parsed.format).toBe("csv")
    expect(parsed.metrics).toHaveLength(3)
    expect(parsed.metrics[0]).toEqual({
      chapterNumber: 1,
      completionRate: 0.825,
      readerRetention: 0.8,
      paragraphComments: 45,
      urgeCount: 30,
      dropDelta: 0,
    })
    // 第 2 章去重以末条为准：0.77，环比掉幅 0.8 - 0.77 = 0.03
    expect(parsed.metrics[1]).toEqual({
      chapterNumber: 2,
      completionRate: 0.79,
      readerRetention: 0.77,
      paragraphComments: 40,
      urgeCount: 25,
      dropDelta: 0.03,
    })
    // 第 3 章 120% 钳位至 1，留存 0.72，掉幅 0.77 - 0.72 = 0.05
    expect(parsed.metrics[2]).toEqual({
      chapterNumber: 3,
      completionRate: 1,
      readerRetention: 0.72,
      paragraphComments: 18,
      urgeCount: 12,
      dropDelta: 0.05,
    })
  })

  it("parses TSV and JSON (array, {metrics}, {chapters}) and supports escaped quotes", () => {
    const tsv = "chapter\tcompletionRate\tparagraphComments\n1\t\"90%\"\t12\n2\t\"\"\"85%\"\"\"\t10"
    const tsvOnlyClean = "chapter\tcompletionRate\tparagraphComments\n1\t90%\t12\n2\t85%\t10"
    expect(() => parsePlatformMetrics(tsv)).toThrow("缺少有效完读率")
    const parsedTsv = parsePlatformMetrics(tsvOnlyClean)
    expect(parsedTsv.format).toBe("tsv")
    expect(parsedTsv.metrics[1]?.dropDelta).toBe(0.05)

    const jsonArray = JSON.stringify([
      { chapterNumber: 5, readerRetention: "68.5%", urgeCount: 9 },
      { chapterNumber: 4, completionRate: 0.75, readerRetention: 0.72 },
    ])
    const parsedArr = parsePlatformMetrics(jsonArray)
    expect(parsedArr.format).toBe("json")
    expect(parsedArr.metrics[0]?.chapterNumber).toBe(4)
    expect(parsedArr.metrics[1]?.completionRate).toBe(0.685)
    expect(parsedArr.metrics[1]?.dropDelta).toBe(0.035)

    const parsedMetricsObj = parsePlatformMetrics(
      JSON.stringify({ metrics: [{ ch: 1, 完读率: 88 }] }),
      "json",
    )
    expect(parsedMetricsObj.metrics[0]?.completionRate).toBe(0.88)

    const parsedChaptersObj = parsePlatformMetrics(
      JSON.stringify({ chapters: [{ chapter_number: 2, retentionRate: "64%" }] }),
    )
    expect(parsedChaptersObj.metrics[0]?.readerRetention).toBe(0.64)
  })

  it("rejects malformed CSV/JSON inputs with explicit errors", () => {
    expect(() => parsePlatformMetrics("chapter,completionRate")).toThrow("至少需要表头行")
    expect(() => parsePlatformMetrics("{bad json")).toThrow("JSON 解析失败")
    expect(() => parsePlatformMetrics(JSON.stringify({ invalid: true }))).toThrow("metrics / chapters")
    expect(() => parsePlatformMetrics(JSON.stringify([123]))).toThrow("不是对象")
    expect(() => parsePlatformMetrics(JSON.stringify([]))).toThrow("未解析到任何有效章节数据")
    expect(() => parsePlatformMetrics(JSON.stringify([{ completionRate: 0.8 }]))).toThrow("缺少有效章号")
    expect(() => parsePlatformMetrics(JSON.stringify([{ chapter: 1, completionRate: -5 }]))).toThrow(
      "缺少有效完读率",
    )
    expect(() => parsePlatformMetrics(JSON.stringify([{ chapter: 1, completionRate: {} }]))).toThrow(
      "缺少有效完读率",
    )
  })

  it("persists to .novel/platform-metrics.json with lock + merge/replace and fails closed on corrupt JSON", async () => {
    const projectPath = "C:/books/book-a"
    const io = createMemoryIo()

    const empty = await loadPlatformMetrics(projectPath, io.deps)
    expect(empty.schemaVersion).toBe(1)
    expect(empty.metrics).toEqual([])

    const first = await importPlatformMetrics(
      projectPath,
      "chapter,completionRate,readerRetention\n1,85%,82%\n2,80%,76%",
      { platform: "tomato" },
      io.deps,
    )
    expect(first.importedCount).toBe(2)
    expect(first.totalCount).toBe(2)
    expect(first.store.platform).toBe("tomato")
    expect(io.dirs).toContain("C:/books/book-a/.novel")
    expect(io.files.has(`C:/books/book-a/.novel/platform-metrics.json`)).toBe(true)

    const merged = await importPlatformMetrics(
      projectPath,
      JSON.stringify([{ chapterNumber: 3, completionRate: 0.77, readerRetention: 0.74 }]),
      { mode: "merge" },
      io.deps,
    )
    expect(merged.totalCount).toBe(3)
    expect(merged.store.platform).toBe("tomato")
    expect(merged.store.metrics[2]?.dropDelta).toBe(0.02)

    const replaced = await importPlatformMetrics(
      projectPath,
      "chapter,completionRate\n10,65%",
      { mode: "replace", platform: "qidian" },
      io.deps,
    )
    expect(replaced.totalCount).toBe(1)
    expect(replaced.store.platform).toBe("qidian")

    const reloaded = await loadPlatformMetrics(projectPath, io.deps)
    expect(reloaded.platform).toBe("qidian")
    expect(reloaded.metrics).toHaveLength(1)

    // 损坏 JSON 与非对象/非法记录 fail-closed
    io.files.set(`C:/books/book-a/.novel/platform-metrics.json`, "{corrupt")
    await expect(loadPlatformMetrics(projectPath, io.deps)).rejects.toThrow("损坏")

    io.files.set(`C:/books/book-a/.novel/platform-metrics.json`, JSON.stringify({ metrics: "bad" }))
    await expect(loadPlatformMetrics(projectPath, io.deps)).rejects.toThrow("缺少有效的 metrics 数组")

    io.files.set(`C:/books/book-a/.novel/platform-metrics.json`, JSON.stringify({ metrics: ["not-obj"] }))
    await expect(loadPlatformMetrics(projectPath, io.deps)).rejects.toThrow("记录格式非法")

    // 非 ENOENT I/O 异常原样抛出
    await expect(
      loadPlatformMetrics(projectPath, {
        readFile: async () => {
          throw new Error("EACCES: permission denied")
        },
      }),
    ).rejects.toThrow("EACCES")
  })

  it("locates single-chapter (>3%) and 3-consecutive-chapter retention cliffs and sorts remaster suggestions by severity", () => {
    const metrics = parsePlatformMetrics(
      [
        "chapter,completionRate,readerRetention,paragraphComments,urgeCount",
        "1,55%,55%,40,30",
        "2,51%,51%,38,28",
        "3,46%,46%,10,8",
        "4,45%,45%,12,10",
        "5,44%,44%,14,11",
        "6,43%,43%,14,11",
        "7,43%,43%,20,20",
        "8,39%,39%,20,20",
        "9,39%,39%,20,20",
        "10,35.5%,35.5%,20,20",
      ].join("\n"),
    ).metrics

    const report = analyzePlatformTelemetryAttribution(
      {
        schemaVersion: 1,
        platform: "tomato",
        metrics,
        updatedAt: "2026-12-31T00:00:00Z",
      },
      [
        {
          chapterNumber: 2,
          hookScore: 30,
          aiPenaltyScore: 42,
          wordCount: 1500,
          titleType: "generic_number",
        },
        {
          chapterNumber: 3,
          hookScore: 45,
          wordCount: 6200,
          titleType: "plain_summary",
        },
        {
          chapterNumber: 8,
          hookScore: 78,
          aiPenaltyScore: 10,
          wordCount: 3000,
          titleType: "suspense_hook",
        },
      ],
    )

    expect(report.platform).toBe("tomato")
    expect(report.totalChapters).toBe(10)
    expect(report.worstDropChapter).toBe(3)
    expect(report.worstDropDelta).toBe(0.05)

    // Ch.2: single_chapter_drop (4% > 3%), Ch.3: single_chapter_drop (5%), Ch.4: consecutive_3_drop (2,3,4),
    // Ch.5 & Ch.6: consecutive_3_drop, Ch.8: single (4%), Ch.10: single (3.5%)
    const ch2 = report.retentionCliffs.find((c) => c.chapterNumber === 2)
    expect(ch2?.trigger).toBe("single_chapter_drop")
    expect(ch2?.causes.map((c) => c.code)).toEqual(
      expect.arrayContaining([
        "opening_packaging_friction",
        "weak_ending_hook",
        "high_ai_flavor",
        "word_count_short",
        "weak_chapter_title",
      ]),
    )

    const ch3 = report.retentionCliffs.find((c) => c.chapterNumber === 3)
    expect(ch3?.causes.map((c) => c.code)).toEqual(
      expect.arrayContaining([
        "opening_packaging_friction",
        "weak_ending_hook",
        "word_count_bloated",
        "weak_chapter_title",
        "low_reader_engagement",
      ]),
    )

    const ch4 = report.retentionCliffs.find((c) => c.chapterNumber === 4)
    expect(ch4?.trigger).toBe("consecutive_3_drop")
    expect(ch4?.consecutiveDropCount).toBe(3)
    expect(ch4?.startChapter).toBe(2)

    // Ch.8 特征全健康 -> 走 unattributed_plot_pacing 兜底归因
    const ch8 = report.retentionCliffs.find((c) => c.chapterNumber === 8)
    expect(ch8?.causes[0]?.code).toBe("unattributed_plot_pacing")

    // 开篇诊断应为 critical（Ch.1 55% < 60%）
    expect(report.openingPackaging.status).toBe("critical")
    expect(report.openingPackaging.chapter1CompletionRate).toBe(0.55)
    expect(report.openingPackaging.chapter3RetentionRate).toBe(0.46)

    // 精修单按严重度 critical -> high -> medium 排序
    const rankOrder = report.remasterSuggestions.map((s) => s.severity)
    const rankMap = { critical: 0, high: 1, medium: 2 }
    for (let i = 1; i < rankOrder.length; i += 1) {
      expect(rankMap[rankOrder[i]!]).toBeGreaterThanOrEqual(rankMap[rankOrder[i - 1]!])
    }
  })

  it("handles trigger='both', empty metrics, watch/healthy opening states, and raw array input", async () => {
    const emptyReport = analyzePlatformTelemetryAttribution([])
    expect(emptyReport.totalChapters).toBe(0)
    expect(emptyReport.averageCompletionRate).toBe(0)
    expect(emptyReport.averageReaderRetention).toBeNull()
    expect(emptyReport.openingPackaging.status).toBe("insufficient_data")

    // 连跌 3 章且第 4 章单章跌 9% -> trigger === "both", severity === "critical"
    const bothMetrics = parsePlatformMetrics(
      "chapter,completionRate\n1,90%\n2,89%\n3,88%\n4,79%",
    ).metrics
    const bothReport = analyzePlatformTelemetryAttribution(bothMetrics)
    const ch4 = bothReport.retentionCliffs.find((c) => c.chapterNumber === 4)
    expect(ch4?.trigger).toBe("both")
    expect(ch4?.severity).toBe("critical")
    expect(bothReport.openingPackaging.status).toBe("healthy")

    // 开篇 watch 分支（Ch.1 >= 60%, Ch.3 累计流失 10%）
    const watchMetrics = parsePlatformMetrics(
      "chapter,completionRate\n1,75%\n2,70%\n3,65%",
    ).metrics
    const watchReport = analyzePlatformTelemetryAttribution(watchMetrics)
    expect(watchReport.openingPackaging.status).toBe("watch")

    // 开篇 critical 分支（Ch.1 >= 60% 但累计流失 >= 15%）
    const steepOpening = parsePlatformMetrics(
      "chapter,completionRate\n1,80%\n2,70%\n3,60%",
    ).metrics
    expect(analyzePlatformTelemetryAttribution(steepOpening).openingPackaging.status).toBe("critical")

    // 默认时钟 & 未知 platform 字符串回退 general
    const io = createMemoryIo()
    const imported = await importPlatformMetrics(
      "C:/books/default-clock",
      JSON.stringify([{ chapterNumber: 1, completionRate: " 72% ", paragraphComments: "invalid" }]),
      undefined,
      { readFile: io.deps.readFile, writeFileAtomic: io.deps.writeFileAtomic, createDirectory: io.deps.createDirectory },
    )
    expect(imported.store.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    io.files.set(
      `C:/books/default-clock/.novel/platform-metrics.json`,
      JSON.stringify({ schemaVersion: 1, platform: "other_unknown", metrics: [{ chapterNumber: 1, completionRate: 0.72 }] }),
    )
    const loadedUnknown = await loadPlatformMetrics("C:/books/default-clock", io.deps)
    expect(loadedUnknown.platform).toBe("general")
  })
})
