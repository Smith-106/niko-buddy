// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import {
  appendWikiMilestoneLog,
  syncLivingDocsAfterChapterAccept,
  syncWikiOverviewProgress,
} from "./wiki-living-docs"

function createMemoryFs(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial))
  return {
    files,
    deps: {
      readFile: vi.fn(async (p: string) => {
        const hit = files.get(p)
        if (hit === undefined) throw new Error(`ENOENT: ${p}`)
        return hit
      }),
      writeFileAtomic: vi.fn(async (p: string, content: string) => {
        files.set(p, content)
      }),
      createDirectory: vi.fn(async (_p: string) => {}),
    },
  }
}

describe("wiki-living-docs (#201.15)", () => {
  it("keeps all manual notes outside the auto-log anchor block when auto entries exceed 500", async () => {
    const manualNotes = Array.from({ length: 30 }, (_, i) => `手工创作笔记第 ${i + 1} 行：重要人物灵感`).join("\n")
    const existingAutoLines = Array.from(
      { length: 500 },
      (_, i) => `- 2026-01-01 \`chapter_accept\` 第${i + 1}章定稿 <!-- [ch-${i + 1}] -->`,
    ).join("\n")
    const initialLog = [
      "---",
      'title: "创作日志"',
      "type: log",
      "---",
      "",
      "# 创作日志",
      "",
      manualNotes,
      "",
      "<!-- niko-buddy:auto-log:start -->",
      existingAutoLines,
      "<!-- niko-buddy:auto-log:end -->",
      "",
      "## 尾部手工备注",
      "卷末伏笔总检清单不可丢失",
    ].join("\n")

    const mem = createMemoryFs({ "/proj/wiki/log.md": initialLog })
    const res = await appendWikiMilestoneLog(
      "/proj",
      {
        kind: "chapter_accept",
        dedupeKey: "ch-501",
        summary: "第501章定稿",
        chapterNumber: 501,
        wordCount: 3200,
        nowIso: "2026-06-01T12:00:00.000Z",
      },
      mem.deps,
    )

    expect(res.updated).toBe(true)
    const written = mem.files.get("/proj/wiki/log.md")!
    // 顶部与尾部全部手工笔记完整保留，无一行被截断
    expect(written).toContain("手工创作笔记第 1 行：重要人物灵感")
    expect(written).toContain("手工创作笔记第 30 行：重要人物灵感")
    expect(written).toContain("卷末伏笔总检清单不可丢失")
    // 锚点内仅滚动保留最近 500 条自动日志
    expect(written).not.toContain("[ch-1]")
    expect(written).toContain("[ch-2]")
    expect(written).toContain("[ch-501]")
  })

  it("deduplicates existing milestone keys idempotently and initializes anchor block on legacy files", async () => {
    const legacy = "# 创作日志\n\n作者手动记录：开书大吉\n"
    const mem = createMemoryFs({ "/proj/wiki/log.md": legacy })

    const first = await appendWikiMilestoneLog(
      "/proj",
      { kind: "milestone", dedupeKey: "arc-1", summary: "第一卷收束", nowIso: "2026-06-01T00:00:00Z" },
      mem.deps,
    )
    expect(first.updated).toBe(true)
    expect(mem.files.get("/proj/wiki/log.md")).toContain("作者手动记录：开书大吉")
    expect(mem.files.get("/proj/wiki/log.md")).toContain("<!-- niko-buddy:auto-log:start -->")

    const duplicate = await appendWikiMilestoneLog(
      "/proj",
      { kind: "milestone", dedupeKey: "arc-1", summary: "第一卷收束", nowIso: "2026-06-02T00:00:00Z" },
      mem.deps,
    )
    expect(duplicate.updated).toBe(false)
  })

  it("enforces monotonic progress by default and allows downward recalibration when forceRecalculate is true", async () => {
    const mem = createMemoryFs()

    await syncWikiOverviewProgress(
      "/proj",
      {
        finalChapterCount: 50,
        latestChapterNumber: 50,
        latestChapterTitle: "决战前夜",
        totalWords: 150000,
        nowIso: "2026-06-01T00:00:00Z",
      },
      mem.deps,
    )
    expect(mem.files.get("/proj/wiki/overview.md")).toContain("正式定稿章节数：50 章")

    // 默认单调保护：滞后同步不倒退
    await syncWikiOverviewProgress(
      "/proj",
      {
        finalChapterCount: 42,
        latestChapterNumber: 42,
        latestChapterTitle: "旧章节",
        totalWords: 120000,
        nowIso: "2026-06-02T00:00:00Z",
      },
      mem.deps,
    )
    const afterMonotonic = mem.files.get("/proj/wiki/overview.md")!
    expect(afterMonotonic).toContain("正式定稿章节数：50 章")
    expect(afterMonotonic).toContain("最新定稿章节：第 50 章《决战前夜》")
    expect(afterMonotonic).toContain("150,000 字")

    // 删章/回滚后 forceRecalculate: true 允许向下校准
    await syncWikiOverviewProgress(
      "/proj",
      {
        finalChapterCount: 42,
        latestChapterNumber: 42,
        latestChapterTitle: "回滚后末章",
        totalWords: 120000,
        nowIso: "2026-06-03T00:00:00Z",
        forceRecalculate: true,
      },
      mem.deps,
    )
    const afterRecalc = mem.files.get("/proj/wiki/overview.md")!
    expect(afterRecalc).toContain("正式定稿章节数：42 章")
    expect(afterRecalc).toContain("最新定稿章节：第 42 章《回滚后末章》")
    expect(afterRecalc).toContain("120,000 字")
  })

  it("syncLivingDocsAfterChapterAccept 共享同步器幂等落盘 log.md 与 overview.md，并在写盘失败时非阻断降级", async () => {
    const mem = createMemoryFs()
    const listChapters = vi.fn(async () => [
      { name: "ch01.md", path: "/proj/QM/chapters/ch01.md" },
      { name: "ch02.md", path: "/proj/QM/chapters/ch02.md" },
      { name: "ch03-draft.md", path: "/proj/QM/chapters/ch03-draft.md" },
    ])

    const first = await syncLivingDocsAfterChapterAccept(
      "/proj",
      { chapterNumber: 3, chapterTitle: "雨夜旧屋", wordCount: 3100, nowIso: "2026-07-01T00:00:00Z" },
      { ...mem.deps, listChapters },
    )
    expect(first).toEqual({ logUpdated: true, overviewUpdated: true, errors: [] })
    expect(mem.files.get("/proj/wiki/log.md")).toContain("采纳定稿《雨夜旧屋》")
    expect(mem.files.get("/proj/wiki/log.md")).toContain("[chapter-accept:ch-3]")
    expect(mem.files.get("/proj/wiki/overview.md")).toContain("正式定稿章节数：3 章")
    expect(mem.files.get("/proj/wiki/overview.md")).toContain("最新定稿章节：第 3 章《雨夜旧屋》")

    // 同章重复调用幂等无重复写入
    const second = await syncLivingDocsAfterChapterAccept(
      "/proj",
      { chapterNumber: 3, chapterTitle: "雨夜旧屋", wordCount: 3100, nowIso: "2026-07-01T00:00:00Z" },
      { ...mem.deps, listChapters },
    )
    expect(second).toEqual({ logUpdated: false, overviewUpdated: false, errors: [] })

    // 写盘失败时非阻断返回 errors，绝不抛错
    const failingDeps = {
      ...mem.deps,
      listChapters,
      writeFileAtomic: vi.fn(async () => {
        throw new Error("EACCES: read-only fs")
      }),
    }
    const degraded = await syncLivingDocsAfterChapterAccept(
      "/proj",
      { chapterNumber: 4, chapterTitle: "风雪归途", nowIso: "2026-07-02T00:00:00Z" },
      failingDeps,
    )
    expect(degraded.logUpdated).toBe(false)
    expect(degraded.overviewUpdated).toBe(false)
    expect(degraded.errors).toHaveLength(2)
    expect(degraded.errors[0]).toContain("log:EACCES")
    expect(degraded.errors[1]).toContain("overview:EACCES")
  })

  it("STD-NB-002: EACCES/EBUSY 瞬态读盘失败绝不触发 writeFileAtomic 覆写手工文档，由组合同步器非阻断记录至 errors", async () => {
    const manualLog = "# 创作日志\n\n作者重要手记，严禁丢失\n"
    const manualOverview = "# 项目概览\n\n作者手写作品大纲简介，严禁丢失\n"
    const mem = createMemoryFs({
      "/proj/wiki/log.md": manualLog,
      "/proj/wiki/overview.md": manualOverview,
    })
    const busyRead = vi.fn(async (p: string) => {
      if (p.endsWith("/wiki/log.md")) {
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" })
      }
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
    })
    const transientDeps = {
      ...mem.deps,
      readFile: busyRead,
    }

    await expect(
      appendWikiMilestoneLog(
        "/proj",
        { kind: "chapter_accept", dedupeKey: "ch-10", summary: "第10章定稿", nowIso: "2026-07-03T00:00:00Z" },
        transientDeps,
      ),
    ).rejects.toThrow("EBUSY")
    await expect(
      syncWikiOverviewProgress(
        "/proj",
        { finalChapterCount: 10, latestChapterNumber: 10, nowIso: "2026-07-03T00:00:00Z" },
        transientDeps,
      ),
    ).rejects.toThrow("EACCES")
    expect(mem.deps.writeFileAtomic).not.toHaveBeenCalled()

    const result = await syncLivingDocsAfterChapterAccept(
      "/proj",
      { chapterNumber: 10, chapterTitle: "暴雨初停", finalChapterCount: 10, nowIso: "2026-07-03T00:00:00Z" },
      transientDeps,
    )
    expect(result.logUpdated).toBe(false)
    expect(result.overviewUpdated).toBe(false)
    expect(result.errors).toHaveLength(2)
    expect(result.errors[0]).toContain("log:EBUSY")
    expect(result.errors[1]).toContain("overview:EACCES")
    expect(mem.deps.writeFileAtomic).not.toHaveBeenCalled()
    expect(mem.files.get("/proj/wiki/log.md")).toBe(manualLog)
    expect(mem.files.get("/proj/wiki/overview.md")).toBe(manualOverview)
  })

  it("Issue #207-5: 125 章项目精修重采纳旧章（Ch.46）绝不用旧章标题覆写第 125 章标题，且里程碑保持 max(chapterNumber)", async () => {
    const existingOverview = [
      "---",
      'title: "项目概览"',
      "type: overview",
      "---",
      "",
      "# 项目概览",
      "",
      "<!-- niko-buddy:auto-progress:start -->",
      "- 正式定稿章节数：125 章",
      "- 最新定稿章节：第 125 章《天穹终战》",
      "- 最近里程碑：第 125 章定稿落库",
      "- 自动同步日期：2026-07-01",
      "<!-- niko-buddy:auto-progress:end -->",
      "",
    ].join("\n")
    const mem = createMemoryFs({
      "/proj/wiki/overview.md": existingOverview,
      "/proj/QM/chapters/chapter-125.md": "# 天穹终战\n\n决战正文",
    })
    const listChapters = vi.fn(async () => [
      { name: "chapter-046.md", path: "/proj/QM/chapters/chapter-046.md" },
      { name: "chapter-125.md", path: "/proj/QM/chapters/chapter-125.md" },
    ])

    const res = await syncLivingDocsAfterChapterAccept(
      "/proj",
      {
        chapterNumber: 46,
        chapterTitle: "旧章精修名",
        wordCount: 3400,
        nowIso: "2026-07-02T00:00:00Z",
      },
      { ...mem.deps, listChapters },
    )
    expect(res.errors).toEqual([])
    const overview = mem.files.get("/proj/wiki/overview.md")!
    expect(overview).toContain("最新定稿章节：第 125 章《天穹终战》")
    expect(overview).not.toContain("第 125 章《旧章精修名》")
    expect(overview).toContain("最近里程碑：第 125 章定稿落库")
    expect(overview).not.toContain("第 46 章定稿落库")
  })
})
