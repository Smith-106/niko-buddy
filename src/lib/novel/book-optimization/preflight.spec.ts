// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { FileNode } from "@/types/wiki"
import { EMPTY_BOOK_RULES } from "../planning/book-rules"
import { collectLongformHealthWarnings } from "./longform-health"
import { runBookOptimizationPreflight } from "./preflight"
import { createBookOptimizationPresetPolicy } from "./types"

describe("book-optimization preflight (zero-LLM)", () => {
  it("扫描全书章节并聚合 BookRules 违规、机械 AI 痕迹、缺失快照与全书健康告警", async () => {
    const files: Record<string, string> = {
      "/book/wiki/chapters/001-初遇.md": "---\ntitle: 初遇\nchapter: 1\n---\n\n# 第一章 初遇\n\n他在城门口拿出智能手机，仿佛整个世界都在此刻静止了，值得一提的是这毫无意义，不禁让人深吸一口气。",
      "/book/wiki/chapters/002-夜行.md": "---\ntitle: 夜行\n---\n\n# 第二章 夜行\n\n雨落在石阶上，陈墨收起长剑推门而入。",
    }
    const tree: FileNode[] = [
      { name: "001-初遇.md", path: "/book/wiki/chapters/001-初遇.md", is_dir: false },
      { name: "002-夜行.md", path: "/book/wiki/chapters/002-夜行.md", is_dir: false },
    ]

    const policy = createBookOptimizationPresetPolicy("legacy_polish")
    const report = await runBookOptimizationPreflight("/book", policy, {
      listDirectory: async () => tree,
      readFile: async (p) => files[p] ?? "",
      listSnapshots: async () => [1],
      loadBookRulesReadOnly: async () => ({
        loaded: true,
        rules: {
          ...EMPTY_BOOK_RULES,
          prohibitions: ["智能手机"],
        },
      }),
      lintProjectOpenKbWiki: async () => ({
        scannedPages: 4,
        issueCount: 5,
        errorCount: 2,
        warnCount: 3,
        byDimension: {
          broken_wikilink: 1,
          orphan_entry: 1,
          missing_frontmatter: 1,
          alias_collision: 1,
          contradictory_metadata: 1,
          read_error: 0,
        },
        issues: [],
      }),
      runAuditLongformHealth: async () => ["高危伏笔未回收 1 项"],
    })

    expect(report.totalChapters).toBe(2)
    expect(report.missingSnapshotChapters).toEqual([2])
    expect(report.openKbErrorCount).toBe(2)
    expect(report.openKbWarnCount).toBe(3)
    expect(report.longformHealthWarnings).toEqual(["高危伏笔未回收 1 项"])

    const ch1 = report.items[0]
    expect(ch1.chapterNumber).toBe(1)
    expect(ch1.hasSnapshot).toBe(true)
    expect(ch1.bookRulesErrors).toBe(1)
    expect(ch1.flagged).toBe(true)

    const ch2 = report.items[1]
    expect(ch2.chapterNumber).toBe(2)
    expect(ch2.hasSnapshot).toBe(false)
    expect(ch2.bookRulesErrors).toBe(0)
    // legacy_polish 模式下缺失快照会被标为待重点处理
    expect(ch2.flagged).toBe(true)
  })

  it("OpenKB 或长篇健康诊断失败时优雅降级并诚实记录 openKbLintError，不阻断 Stage 1 初筛", async () => {
    const tree: FileNode[] = [
      { name: "001.md", path: "/book/wiki/chapters/001.md", is_dir: false },
    ]
    const policy = createBookOptimizationPresetPolicy("serial_threshold_repair")
    const report = await runBookOptimizationPreflight("/book", policy, {
      listDirectory: async () => tree,
      readFile: async () => "# 第一章\n\n他沿着江岸缓步前行。",
      listSnapshots: async () => [1],
      loadBookRulesReadOnly: async () => ({ loaded: false, rules: EMPTY_BOOK_RULES }),
      lintProjectOpenKbWiki: async () => {
        throw new Error("kb unavailable")
      },
      runAuditLongformHealth: async () => {
        throw new Error("health unavailable")
      },
    })

    expect(report.totalChapters).toBe(1)
    expect(report.openKbErrorCount).toBe(0)
    expect(report.openKbLintError).toBe("kb unavailable")
    expect(report.unreadableChapters).toEqual([])
    expect(report.longformHealthWarnings).toEqual([])
    expect(report.items[0].flagged).toBe(false)
  })

  it("DEF-W2-036: BookRules 损坏或存在 schemaErrors 时强制 fail-closed 抛错，且传入 failOnCorrupt: true", async () => {
    const policy = createBookOptimizationPresetPolicy("serial_threshold_repair")
    let receivedOptions: unknown
    await expect(
      runBookOptimizationPreflight("/book", policy, {
        listDirectory: async () => [],
        readFile: async () => "",
        listSnapshots: async () => [],
        loadBookRulesReadOnly: async (_root, _rf, opts) => {
          receivedOptions = opts
          return { loaded: false, rules: EMPTY_BOOK_RULES, loadError: "书籍规则 JSON 损坏" }
        },
        lintProjectOpenKbWiki: async () => ({
          scannedPages: 0, issueCount: 0, errorCount: 0, warnCount: 0,
          byDimension: { broken_wikilink: 0, orphan_entry: 0, missing_frontmatter: 0, alias_collision: 0, contradictory_metadata: 0, read_error: 0 },
          issues: [],
        }),
        runAuditLongformHealth: async () => [],
      }),
    ).rejects.toThrow("书籍规则 JSON 损坏")
    expect(receivedOptions).toEqual({ failOnCorrupt: true })

    await expect(
      runBookOptimizationPreflight("/book", policy, {
        listDirectory: async () => [],
        readFile: async () => "",
        listSnapshots: async () => [],
        loadBookRulesReadOnly: async () => ({
          loaded: true,
          rules: EMPTY_BOOK_RULES,
          schemaErrors: [{ path: "prohibitions", key: "prohibitions", message: "must be array" }],
        }),
        lintProjectOpenKbWiki: async () => ({
          scannedPages: 0, issueCount: 0, errorCount: 0, warnCount: 0,
          byDimension: { broken_wikilink: 0, orphan_entry: 0, missing_frontmatter: 0, alias_collision: 0, contradictory_metadata: 0, read_error: 0 },
          issues: [],
        }),
        runAuditLongformHealth: async () => [],
      }),
    ).rejects.toThrow("Schema")
  })

  it("DEF-W2-036: 章节目录区分 ENOENT 与真实 IO 失败，单章读取失败暴露于 unreadableChapters", async () => {
    const policy = createBookOptimizationPresetPolicy("serial_threshold_repair")
    const baseDeps = {
      listSnapshots: async () => [],
      loadBookRulesReadOnly: async () => ({ loaded: false, rules: EMPTY_BOOK_RULES }),
      lintProjectOpenKbWiki: async () => ({
        scannedPages: 0, issueCount: 0, errorCount: 0, warnCount: 0,
        byDimension: { broken_wikilink: 0, orphan_entry: 0, missing_frontmatter: 0, alias_collision: 0, contradictory_metadata: 0, read_error: 0 },
        issues: [],
      }),
      runAuditLongformHealth: async () => [],
    }

    // ENOENT 目录不存在 -> 返回 0 章
    const missingDirReport = await runBookOptimizationPreflight("/book", policy, {
      ...baseDeps,
      listDirectory: async () => {
        throw new Error("ENOENT: no such file or directory")
      },
      readFile: async () => "",
    })
    expect(missingDirReport.totalChapters).toBe(0)
    expect(missingDirReport.unreadableChapters).toEqual([])

    // 非 ENOENT 目录读取错误 -> fail-closed 抛出
    await expect(
      runBookOptimizationPreflight("/book", policy, {
        ...baseDeps,
        listDirectory: async () => {
          throw new Error("EACCES: permission denied")
        },
        readFile: async () => "",
      }),
    ).rejects.toThrow("EACCES")

    // 单章读取失败 -> 暴露于 unreadableChapters 而不静默吞掉
    const tree: FileNode[] = [
      { name: "001.md", path: "/book/wiki/chapters/001.md", is_dir: false },
      { name: "002.md", path: "/book/wiki/chapters/002.md", is_dir: false },
    ]
    const partialReport = await runBookOptimizationPreflight("/book", policy, {
      ...baseDeps,
      listDirectory: async () => tree,
      readFile: async (p) => {
        if (p.endsWith("002.md")) throw new Error("EIO: disk read error")
        return "# 第一章\n\n他沿着江岸缓步前行。"
      },
    })
    expect(partialReport.totalChapters).toBe(1)
    expect(partialReport.unreadableChapters).toEqual([
      { filePath: "/book/wiki/chapters/002.md", error: "EIO: disk read error" },
    ])
  })

  it("REV-034: collectLongformHealthWarnings 直接调用 novel 领域原语聚合 5 类健康告警且单项失败可降级", async () => {
    const warnings = await collectLongformHealthWarnings("/book", {
      listChapters: async () => [
        { name: "001.md", path: "/book/wiki/chapters/001.md" },
        { name: "040.md", path: "/book/wiki/chapters/040.md" },
      ],
      loadForeshadowing: async () => ({
        lastUpdated: "2026-12-10T00:00:00.000Z",
        items: [
          {
            id: "fs-1",
            name: "古玉伏笔",
            description: "埋设于第一章",
            plantedChapter: 1,
            advancedChapters: [],
            status: "planted",
            urgency: "high",
            relatedCharacters: [],
            relatedEvents: [],
            notes: "",
          },
        ],
      }),
      loadStatus: async () => ({
        schema_version: "1",
        session_id: "sess-1",
        source: "deep_chapter_generation",
        created_at: "2026-12-10T00:00:00.000Z",
        updated_at: "2026-12-10T00:00:00.000Z",
        status: "idle",
        active_step_index: null,
        current_task: {
          task_id: "t1",
          conversation_id: "c1",
          user_request: "opt",
          checkpoint_stage: "started",
          status: "idle",
        },
        draft: {
          draft_id: "d1",
          file_path: "",
          draft_status: "superseded",
          updated_at: "2026-12-10T00:00:00.000Z",
        },
        decision_gates: {
          consistency: "pending",
          anti_ai: "pending",
          quality: "pending",
        },
        evidence_refs: [],
        chase_debt: {
          debts: [
            {
              id: "cd-1",
              debt_type: "cliffhanger",
              status: "active",
              source_chapter: 10,
              due_chapter: 20,
              current_amount: 1.5,
            },
          ],
          last_updated_chapter: 40,
        },
      }) as never,
      loadSubplotBoard: async () => ({
        lastUpdated: "2026-12-10T00:00:00.000Z",
        items: [
          {
            id: "sp-1",
            title: "北境密令",
            status: "active",
            startChapter: 5,
            targetResolutionChapter: 25,
            summary: "逾期未收束",
          },
        ],
      }) as never,
      loadEmotionLedger: async () => ({
        lastUpdated: "2026-12-10T00:00:00.000Z",
        entries: [
          {
            characterName: "林砚",
            valence: -0.9,
            arousal: 0.8,
            dominance: -0.5,
            netValue: -1.2,
            lastUpdatedChapter: 40,
            history: [],
          },
        ],
      }) as never,
      listDrafts: async () => [],
      runContinuityPreflight: async () => [
        { severity: "error", type: "consistency", message: "角色境界冲突" },
        { severity: "error", type: "consistency", message: "engine down", evidence: "engine_error" },
      ] as never,
    })

    expect(warnings).toEqual([
      "全书存在 1 条严重超期未回收伏笔",
      "全书存在 1 条超期追读债",
      "全书存在 1 条超期支线",
      expect.stringMatching(/^情绪账本已触发熔断：/),
      "Canon 正史库检测到 1 项一致性错误",
    ])

    // 单项来源抛错时降级，其余维度仍正常输出
    const degraded = await collectLongformHealthWarnings("/book", {
      listChapters: async () => [{ name: "010.md", path: "/book/wiki/chapters/010.md" }],
      loadForeshadowing: async () => {
        throw new Error("foreshadowing read error")
      },
      loadStatus: async () => null,
      loadSubplotBoard: async () => ({ items: [], lastUpdated: "" }),
      loadEmotionLedger: async () => ({ entries: [], lastUpdated: "" }),
      listDrafts: async () => [],
      runContinuityPreflight: async () => [
        { severity: "error", type: "consistency", message: "时间线矛盾" },
      ] as never,
    })
    expect(degraded).toEqual(["Canon 正史库检测到 1 项一致性错误"])
  })

  it("REV2-050: 同时扫描 wiki/chapters 与 QM/chapters，按章号去重且确定性优先 wiki/chapters", async () => {
    const policy = createBookOptimizationPresetPolicy("serial_threshold_repair")
    const wikiFiles: Record<string, string> = {
      "/book/wiki/chapters/001.md": "---\ntitle: 第一章主目录版\nchapter: 1\n---\n\n# 第一章主目录版\n\n雨落在青石阶上。",
      "/book/wiki/chapters/003.md": "---\ntitle: 第三章主目录版\nchapter: 3\n---\n\n# 第三章主目录版\n\n他推门而入。",
    }
    const qmFiles: Record<string, string> = {
      "/book/QM/chapters/001.md": "---\ntitle: 第一章QM旧版\nchapter: 1\n---\n\n# 第一章QM旧版\n\n旧版正文。",
      "/book/QM/chapters/002.md": "---\ntitle: 第二章仅在QM\nchapter: 2\n---\n\n# 第二章仅在QM\n\n夜风穿过长廊。",
    }
    const allFiles: Record<string, string> = { ...wikiFiles, ...qmFiles }
    const listedDirs: string[] = []

    const report = await runBookOptimizationPreflight("/book", policy, {
      listDirectory: async (dirPath: string) => {
        listedDirs.push(dirPath)
        if (dirPath.endsWith("/wiki/chapters")) {
          return [
            { name: "001.md", path: "/book/wiki/chapters/001.md", is_dir: false },
            { name: "003.md", path: "/book/wiki/chapters/003.md", is_dir: false },
          ]
        }
        if (dirPath.endsWith("/QM/chapters")) {
          return [
            { name: "001.md", path: "/book/QM/chapters/001.md", is_dir: false },
            { name: "002.md", path: "/book/QM/chapters/002.md", is_dir: false },
          ]
        }
        return []
      },
      readFile: async (p) => allFiles[p] ?? "",
      listSnapshots: async () => [1, 2, 3],
      loadBookRulesReadOnly: async () => ({ loaded: false, rules: EMPTY_BOOK_RULES }),
      lintProjectOpenKbWiki: async () => ({
        scannedPages: 0,
        issueCount: 0,
        errorCount: 0,
        warnCount: 0,
        byDimension: {
          broken_wikilink: 0,
          orphan_entry: 0,
          missing_frontmatter: 0,
          alias_collision: 0,
          contradictory_metadata: 0,
          read_error: 0,
        },
        issues: [],
      }),
      runAuditLongformHealth: async () => [],
    })

    expect(listedDirs).toContain("/book/wiki/chapters")
    expect(listedDirs).toContain("/book/QM/chapters")
    expect(report.totalChapters).toBe(3)
    expect(report.items.map((item) => item.chapterNumber)).toEqual([1, 2, 3])
    // 即使字典序 "QM" < "wiki"，第 1 章仍确定性优先采用 wiki/chapters
    expect(report.items[0]!.filePath).toBe("/book/wiki/chapters/001.md")
    expect(report.items[0]!.title).toBe("第一章主目录版")
    // 仅存在于 QM/chapters 的第 2 章必须合入结果
    expect(report.items[1]!.filePath).toBe("/book/QM/chapters/002.md")
    expect(report.items[1]!.title).toBe("第二章仅在QM")
    expect(report.items[2]!.filePath).toBe("/book/wiki/chapters/003.md")
  })

  it("REV2-050: wiki/chapters 缺失（ENOENT）时兜底扫描 QM/chapters，QM/chapters 非 ENOENT 时 fail-closed", async () => {
    const policy = createBookOptimizationPresetPolicy("serial_threshold_repair")
    const baseDeps = {
      listSnapshots: async () => [1],
      loadBookRulesReadOnly: async () => ({ loaded: false, rules: EMPTY_BOOK_RULES }),
      lintProjectOpenKbWiki: async () => ({
        scannedPages: 0,
        issueCount: 0,
        errorCount: 0,
        warnCount: 0,
        byDimension: {
          broken_wikilink: 0,
          orphan_entry: 0,
          missing_frontmatter: 0,
          alias_collision: 0,
          contradictory_metadata: 0,
          read_error: 0,
        },
        issues: [],
      }),
      runAuditLongformHealth: async () => [],
    }

    const qmOnlyReport = await runBookOptimizationPreflight("/book", policy, {
      ...baseDeps,
      listDirectory: async (dirPath: string) => {
        if (dirPath.endsWith("/wiki/chapters")) {
          throw new Error("ENOENT: wiki/chapters missing")
        }
        return [{ name: "001.md", path: "/book/QM/chapters/001.md", is_dir: false }]
      },
      readFile: async () => "# 第一章 QM 章节\n\n长夜未央。",
    })
    expect(qmOnlyReport.totalChapters).toBe(1)
    expect(qmOnlyReport.items[0]!.filePath).toBe("/book/QM/chapters/001.md")

    await expect(
      runBookOptimizationPreflight("/book", policy, {
        ...baseDeps,
        listDirectory: async (dirPath: string) => {
          if (dirPath.endsWith("/QM/chapters")) {
            throw new Error("EACCES: QM/chapters unreadable")
          }
          return []
        },
        readFile: async () => "",
      }),
    ).rejects.toThrow("EACCES")
  })
})
