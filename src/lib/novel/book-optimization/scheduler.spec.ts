// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/types/app-config"
import type { DeepChapterDecisionGates } from "../chapter/deep-chapter-decision-gates"
import type { ChapterSnapshot, IngestResult } from "../chapter/chapter-ingest-types"

const memFs = new Map<string, string>()

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  const writeFileAtomic = vi.fn(async (path: string, content: string) => {
    memFs.set(path.replace(/\\/g, "/"), content)
  })
  return {
    ...actual,
    readFile: vi.fn(async (path: string) => {
      const key = path.replace(/\\/g, "/")
      const val = memFs.get(key)
      if (val === undefined) throw new Error(`ENOENT: ${key}`)
      return val
    }),
    writeFileAtomic,
    writeFilesAtomic: vi.fn(async (files: Array<[string, string]>) => {
      for (const [p, c] of files) await writeFileAtomic(p, c)
    }),
    writeFile: vi.fn(async (path: string, content: string) => {
      memFs.set(path.replace(/\\/g, "/"), content)
    }),
    deletePath: vi.fn(async (path: string) => {
      memFs.delete(path.replace(/\\/g, "/"))
    }),
    deleteFile: vi.fn(async (path: string) => {
      memFs.delete(path.replace(/\\/g, "/"))
    }),
    createDirectory: vi.fn(async () => {}),
    fileExists: vi.fn(async (path: string) => memFs.has(path.replace(/\\/g, "/"))),
    listDirectory: vi.fn(async (dirPath: string) => {
      const normDir = dirPath.replace(/\\/g, "/").replace(/\/+$/, "")
      const prefix = `${normDir}/`
      const entries: Array<{ name: string; path: string; is_dir: boolean }> = []
      for (const key of memFs.keys()) {
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        if (!rest.includes("/")) {
          entries.push({ name: rest, path: key, is_dir: false })
        }
      }
      return entries
    }),
  }
})

import * as fsCommands from "@/commands/fs"
import { listBookOptimizationDrafts, loadBookOptimizationDraft, loadBookOptimizationDraftDetailed, saveBookOptimizationDraft } from "./drafts"
import {
  createBookOptimizationState,
  deriveRemainingOptimizationQueue,
  loadBookOptimizationState,
  resumeBookOptimizationState,
  saveBookOptimizationState,
} from "./resume"
import {
  acceptBookOptimizationDrafts,
  BookOptimizationUnacceptedDraftsError,
  createChapterStatePersister,
  discardBookOptimizationBatch,
  rejectBookOptimizationDraft,
  runBookOptimization,
  type ChapterEvaluationContext,
  type ChapterRevisionContext,
} from "./scheduler"
import { isAllowedBookOptimizationChapterPath } from "./scheduler-accept"
import {
  BOOK_OPTIMIZATION_CONCURRENCY_MAX,
  BOOK_OPTIMIZATION_EXTRA_INSTRUCTION_MAX_LENGTH,
  BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP,
  BOOK_OPTIMIZATION_MAX_RETRIES_HARD_CAP,
  createBookOptimizationPresetPolicy,
  normalizeBookOptimizationQueue,
  type BookOptimizationGateSnapshot,
  type BookOptimizationPreflightReport,
  type BookOptimizationState,
} from "./types"

const PROJECT = "/test-novel"
const LLM: LlmConfig = {
  provider: "openai",
  apiKey: "test-key",
  model: "test-model",
  ollamaUrl: "",
  customEndpoint: "https://example.invalid/v1",
  maxContextSize: 128000,
}

function makePreflight(chapters: number[]): BookOptimizationPreflightReport {
  return {
    projectPath: PROJECT,
    generatedAt: "2026-12-10T00:00:00.000Z",
    totalChapters: chapters.length,
    flaggedChapters: chapters.length,
    missingSnapshotChapters: [],
    openKbErrorCount: 0,
    openKbWarnCount: 0,
    longformHealthWarnings: [],
    items: chapters.map((n) => ({
      chapterNumber: n,
      filePath: `${PROJECT}/wiki/chapters/${String(n).padStart(3, "0")}.md`,
      title: `第 ${n} 章`,
      wordCount: 1500,
      hasSnapshot: true,
      bookRulesErrors: 0,
      bookRulesWarnings: 0,
      slopPenalty: 0.5,
      slopPer1k: 0.3,
      slopHitCount: 0,
      flagged: true,
      reasons: [],
    })),
  }
}

function makeSnapshot(overrides: Partial<BookOptimizationGateSnapshot> = {}): BookOptimizationGateSnapshot {
  const gates: DeepChapterDecisionGates = {
    consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
    anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
    quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
    overall: "pass",
  }
  return {
    p0Passed: true,
    p0ErrorCount: 0,
    p1Passed: true,
    p1ErrorCount: 0,
    slopPenalty: 0.5,
    slopPer1k: 0.4,
    slopHitCount: 0,
    p2Passed: true,
    p2Evaluated: true,
    sixDimMedian: 8.8,
    minDimensionScore: 8.0,
    overallPassed: true,
    failedReasons: [],
    weakestDimensions: [],
    decisionGates: gates,
    ...overrides,
  }
}

function seedChapter(chapterNumber: number, body: string): string {
  const path = `${PROJECT}/wiki/chapters/${String(chapterNumber).padStart(3, "0")}.md`
  memFs.set(path, `---\ntitle: 第 ${chapterNumber} 章\n---\n\n# 第 ${chapterNumber} 章\n\n${body}`)
  return path
}

describe("book-optimization scheduler & draft-first accept", () => {
  beforeEach(() => {
    memFs.clear()
  })

  it("已达标章节跳过返修，未达标章节返修落草稿且绝不改动正式正文（Draft-first）", async () => {
    const ch1Path = seedChapter(1, "林舟推开木门，雨水顺着檐角滴落。")
    const ch2Path = seedChapter(2, "林舟站在桥头，心中百感交集。")
    const originalCh2 = memFs.get(ch2Path)

    const reviseCalls: number[] = []
    const summary = await runBookOptimization(PROJECT, {
      policy: {
        ...createBookOptimizationPresetPolicy("serial_threshold_repair"),
        scope: "all",
      },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => `${PROJECT}/wiki/chapters/${String(n).padStart(3, "0")}.md`,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx: ChapterEvaluationContext) => {
          if (ctx.chapterNumber === 1) {
            return { snapshot: makeSnapshot({ sixDimMedian: 9.0, overallPassed: true }) }
          }
          const isRevised = ctx.content.includes("攥紧了怀中的密信")
          return {
            snapshot: isRevised
              ? makeSnapshot({ sixDimMedian: 8.9, minDimensionScore: 8.2, overallPassed: true })
              : makeSnapshot({
                  p2Passed: false,
                  sixDimMedian: 7.4,
                  minDimensionScore: 6.8,
                  overallPassed: false,
                  failedReasons: ["P2 六维中位分 7.40 低于设定门槛 8.5"],
                }),
          }
        },
        reviseChapter: async (ctx: ChapterRevisionContext) => {
          reviseCalls.push(ctx.chapterNumber)
          return "林舟站在桥头，指节发白，攥紧了怀中的密信。"
        },
      },
    })

    expect(summary.phase).toBe("completed")
    expect(summary.passed).toBe(1)
    expect(summary.ready).toBe(1)
    expect(reviseCalls).toEqual([2])

    // Draft-first 验证：正式文件完全未动，候选稿存在草稿区
    expect(memFs.get(ch2Path)).toBe(originalCh2)
    expect(memFs.get(ch1Path)).toContain("林舟推开木门")
    const draft2 = await loadBookOptimizationDraft(PROJECT, 2)
    expect(draft2?.status).toBe("ready")
    expect(draft2?.candidateContent).toContain("攥紧了怀中的密信")

    // 无 status.json 时自动自举写入合法 .novel/status.json
    const persistedStatusRaw = memFs.get(`${PROJECT}/.novel/status.json`)
    expect(persistedStatusRaw).toBeDefined()
    const state = await loadBookOptimizationState(PROJECT)
    expect(state?.perChapter[1]?.status).toBe("passed")
    expect(state?.perChapter[2]?.status).toBe("ready")
  })

  it("退化守卫回退并保留前轮最佳稿（manual_review），且支持 pause_batch 暂停与断点续跑", async () => {
    seedChapter(1, "陈默握剑站在山门前，远方雷声滚滚。")
    seedChapter(2, "陈默进入大殿，掌门低声交代任务。")

    let ch1ReviseCount = 0
    const firstRun = await runBookOptimization(PROJECT, {
      policy: {
        ...createBookOptimizationPresetPolicy("serial_threshold_repair"),
        scope: "all",
        executionOrder: "serial",
        maxRetriesPerChapter: 2,
        onGateFailure: "pause_batch",
      },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => `${PROJECT}/wiki/chapters/${String(n).padStart(3, "0")}.md`,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => {
          if (ctx.chapterNumber === 1) {
            if (ctx.content.includes("第一轮改进")) {
              return { snapshot: makeSnapshot({ p2Passed: false, sixDimMedian: 8.1, overallPassed: false, failedReasons: ["略低于 8.5"] }) }
            }
            if (ctx.content.includes("第二轮崩坏")) {
              return { snapshot: makeSnapshot({ p0Passed: false, p0ErrorCount: 1, p2Passed: false, sixDimMedian: 7.0, overallPassed: false, failedReasons: ["P0 冲突"] }) }
            }
            return { snapshot: makeSnapshot({ p2Passed: false, sixDimMedian: 7.4, overallPassed: false, failedReasons: ["初始偏低"] }) }
          }
          return { snapshot: makeSnapshot({ sixDimMedian: 8.9, overallPassed: true }) }
        },
        reviseChapter: async () => {
          ch1ReviseCount += 1
          return ch1ReviseCount === 1
            ? "第一轮改进：陈默握剑站在山门前，雷光映亮他的眉骨。"
            : "第二轮崩坏：陈默突然复活并掏出光剑。"
        },
      },
    })

    expect(firstRun.phase).toBe("paused")
    expect(firstRun.manualReview).toBe(1)
    expect(firstRun.passed).toBe(0)

    const draft1 = await loadBookOptimizationDraft(PROJECT, 1)
    expect(draft1?.status).toBe("manual_review")
    expect(draft1?.degradedRollbackCount).toBe(1)
    expect(draft1?.candidateContent).toContain("第一轮改进")
    expect(draft1?.candidateContent).not.toContain("第二轮崩坏")

    // 断点续跑：不再重跑第 1 章，仅处理剩余的第 2 章
    const evaluatedOnResume: number[] = []
    const secondRun = await runBookOptimization(PROJECT, {
      policy: {
        ...createBookOptimizationPresetPolicy("serial_threshold_repair"),
        scope: "all",
      },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => `${PROJECT}/wiki/chapters/${String(n).padStart(3, "0")}.md`,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => {
          evaluatedOnResume.push(ctx.chapterNumber)
          return { snapshot: makeSnapshot({ sixDimMedian: 8.9, overallPassed: true }) }
        },
      },
    })

    expect(evaluatedOnResume).toEqual([2])
    expect(secondRun.phase).toBe("completed")
    expect(secondRun.passed).toBe(1)
    expect(secondRun.manualReview).toBe(1)
  })

  it("legacy_polish 一致性修复模式按章序串行执行、不遮蔽实体占位符并把前序修订摘要注入后续章节", async () => {
    seedChapter(1, "第 1 天，林河在城门口受了重伤，左肩被刺穿。")
    seedChapter(2, "第 2 天，林河毫发无损地举起千斤石锁。")

    const capturedBriefs = new Map<number, string>()
    const capturedContents = new Map<number, string>()
    await runBookOptimization(PROJECT, {
      policy: {
        ...createBookOptimizationPresetPolicy("legacy_polish"),
        scope: "all",
      },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => `${PROJECT}/wiki/chapters/${String(n).padStart(3, "0")}.md`,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => {
          const fixed = ctx.content.includes("[已修]")
          return {
            snapshot: fixed
              ? makeSnapshot({ p2Evaluated: false, overallPassed: true })
              : makeSnapshot({
                  p0Passed: false,
                  p0ErrorCount: 1,
                  p2Evaluated: false,
                  overallPassed: false,
                  failedReasons: ["P0 时间线矛盾"],
                }),
          }
        },
        reviseChapter: async (ctx) => {
          capturedBriefs.set(ctx.chapterNumber, ctx.brief)
          capturedContents.set(ctx.chapterNumber, ctx.content)
          return `[已修] ${ctx.content}`
        },
      },
    })

    // consistency_repair 必须传递未遮蔽的真实日期/数字/专名，不能出现 ⟦LOCK 占位符
    expect(capturedContents.get(1)).toContain("第 1 天")
    expect(capturedContents.get(1)).not.toContain("⟦LOCK")
    expect(capturedContents.get(2)).toContain("第 2 天")
    expect(capturedContents.get(2)).not.toContain("⟦LOCK")
    expect(capturedBriefs.get(2)).toContain("前序章节已执行的一致性修订")
    expect(capturedBriefs.get(2)).toContain("第 1 章")
  })

  it("采纳草稿遵守 DI-2 磁盘冲突守卫，并严格按「先全部 accept、后升序 ingest」执行，支持驳回与丢弃", async () => {
    const ch1Path = seedChapter(1, "旧文一。")
    const ch2Path = seedChapter(2, "旧文二。")
    const ch3Path = seedChapter(3, "旧文三。")

    await runBookOptimization(PROJECT, {
      policy: {
        ...createBookOptimizationPresetPolicy("serial_threshold_repair"),
        scope: "all",
      },
      llmConfig: LLM,
      preflight: makePreflight([1, 2, 3]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => `${PROJECT}/wiki/chapters/${String(n).padStart(3, "0")}.md`,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => ({
          snapshot: ctx.content.includes("优化稿")
            ? makeSnapshot({ overallPassed: true })
            : makeSnapshot({ p2Passed: false, sixDimMedian: 7.2, overallPassed: false, failedReasons: ["偏低"] }),
        }),
        reviseChapter: async (ctx) => `优化稿-${ctx.chapterNumber}：正文更加凝练有力。`,
      },
    })

    // 模拟作者在审阅期间手动修改了第 2 章（触发 DI-2 冲突守卫）
    memFs.set(ch2Path, `${memFs.get(ch2Path)}\n作者手动补充的一行。`)

    const timeline: string[] = []
    const acceptRes = await acceptBookOptimizationDrafts(PROJECT, {
      chapterNumbers: [3, 1, 2], // 故意乱序传入，验证内部按章号升序处理
      ingestAfterAccept: true,
      deps: {
        findChapterFileByNumber: async (_pp, n) => `${PROJECT}/wiki/chapters/${String(n).padStart(3, "0")}.md`,
        writeFileAtomic: async (path, content) => {
          timeline.push(`write:${path.slice(-6)}`)
          memFs.set(path.replace(/\\/g, "/"), content)
        },
        invalidateChapterCache: () => {},
        syncWikiFtsAfterWrite: async () => {},
        ingestChapter: async (_pp, chapterPath): Promise<IngestResult> => {
          timeline.push(`ingest:${chapterPath.slice(-6)}`)
          if (chapterPath.endsWith("003.md")) {
            return { snapshot: null, failReason: "no_llm" }
          }
          return { snapshot: { chapterNumber: 1 } as ChapterSnapshot }
        },
      },
    })

    expect(acceptRes.accepted).toBe(2)
    expect(acceptRes.conflicts).toHaveLength(1)
    expect(acceptRes.conflicts[0].chapterNumber).toBe(2)
    // 第 2 章未被覆盖
    expect(memFs.get(ch2Path)).toContain("作者手动补充的一行")
    // 第 1、3 章已写入优化稿
    expect(memFs.get(ch1Path)).toContain("优化稿-1")
    expect(memFs.get(ch3Path)).toContain("优化稿-3")
    // 严格先全部写盘再按升序 ingest
    expect(timeline).toEqual([
      "write:001.md",
      "write:003.md",
      "ingest:001.md",
      "ingest:003.md",
    ])
    expect(acceptRes.ingestResults).toEqual([
      { chapterNumber: 1, status: "ok", message: undefined },
      { chapterNumber: 3, status: "failed", message: "no_llm" },
    ])

    // 驳回第 2 章
    expect(await rejectBookOptimizationDraft(PROJECT, 2)).toBe(true)
    const afterReject = await loadBookOptimizationState(PROJECT)
    expect(afterReject?.perChapter[2]?.status).toBe("rejected")

    // 丢弃整批清理草稿
    expect(await discardBookOptimizationBatch(PROJECT)).toBe(true)
    const afterDiscard = await loadBookOptimizationState(PROJECT)
    expect(afterDiscard?.phase).toBe("idle")
    expect(await loadBookOptimizationDraft(PROJECT, 1)).toBeNull()
  })

  it("含失败章的已完成批次支持断点续跑重试失败章，且空草稿在采纳时触发 empty 冲突拦截", async () => {
    seedChapter(1, "旧章一。")
    seedChapter(2, "旧章二。")

    // 第 1 章成功、第 2 章评估抛错标为 failed
    const first = await runBookOptimization(PROJECT, {
      policy: {
        ...createBookOptimizationPresetPolicy("serial_threshold_repair"),
        scope: "all",
      },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => `${PROJECT}/wiki/chapters/${String(n).padStart(3, "0")}.md`,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => {
          if (ctx.chapterNumber === 2) throw new Error("fatal eval error")
          return {
            snapshot: ctx.content.includes("重修稿")
              ? makeSnapshot({ overallPassed: true })
              : makeSnapshot({ p2Passed: false, sixDimMedian: 7.1, overallPassed: false, failedReasons: ["偏低"] }),
          }
        },
        reviseChapter: async () => "重修稿：节奏紧凑有力。",
      },
    })
    expect(first.phase).toBe("completed")
    expect(first.ready).toBe(1)
    expect(first.failed).toHaveLength(1)
    expect(first.failed[0].chapterNumber).toBe(2)

    // 续跑应仅重试第 2 章（failed）
    const retried: number[] = []
    const resumed = await runBookOptimization(PROJECT, {
      policy: {
        ...createBookOptimizationPresetPolicy("serial_threshold_repair"),
        scope: "all",
      },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => `${PROJECT}/wiki/chapters/${String(n).padStart(3, "0")}.md`,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => {
          retried.push(ctx.chapterNumber)
          return { snapshot: makeSnapshot({ overallPassed: true }) }
        },
      },
    })
    expect(retried).toEqual([2])
    expect(resumed.failed).toHaveLength(0)
    expect(resumed.passed).toBe(1)

    // 模拟磁盘草稿被清空 → 采纳必须返回 empty 冲突且不覆盖正式正文
    const draft1Key = `${PROJECT}/.novel/book-optimization-drafts/1.json`
    const draft1Json = JSON.parse(memFs.get(draft1Key)!) as Record<string, unknown>
    draft1Json.candidateContent = "   "
    memFs.set(draft1Key, JSON.stringify(draft1Json))

    const acceptRes = await acceptBookOptimizationDrafts(PROJECT, {
      chapterNumbers: [1],
      ingestAfterAccept: false,
      deps: {
        findChapterFileByNumber: async () => `${PROJECT}/wiki/chapters/001.md`,
      },
    })
    expect(acceptRes.accepted).toBe(0)
    expect(acceptRes.conflicts).toEqual([{ chapterNumber: 1, reason: "empty" }])
    expect(memFs.get(`${PROJECT}/wiki/chapters/001.md`)).toContain("旧章一")
  })

  it("采纳后摄取命中 DEF-034 validation_failed 时降级为 partial，且多章写入中途抛错仍刷盘已采纳状态", async () => {
    const ch1Path = seedChapter(1, "旧章一。")
    const ch2Path = seedChapter(2, "旧章二。")

    await runBookOptimization(PROJECT, {
      policy: {
        ...createBookOptimizationPresetPolicy("serial_threshold_repair"),
        scope: "all",
      },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => `${PROJECT}/wiki/chapters/${String(n).padStart(3, "0")}.md`,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => ({
          snapshot: ctx.content.includes("重修")
            ? makeSnapshot({ overallPassed: true })
            : makeSnapshot({ p2Passed: false, sixDimMedian: 7.0, overallPassed: false, failedReasons: ["偏低"] }),
        }),
        reviseChapter: async (ctx) => `重修第 ${ctx.chapterNumber} 章正文。`,
      },
    })

    // 1. 第 1 章写入成功、第 2 章写入抛错时，第 1 章的 accepted 状态必须已刷盘保存
    await expect(
      acceptBookOptimizationDrafts(PROJECT, {
        chapterNumbers: [1, 2],
        ingestAfterAccept: false,
        deps: {
          findChapterFileByNumber: async (_pp, n) => `${PROJECT}/wiki/chapters/${String(n).padStart(3, "0")}.md`,
          writeFileAtomic: async (path, content) => {
            if (path.endsWith("002.md")) throw new Error("disk full")
            memFs.set(path.replace(/\\/g, "/"), content)
          },
          invalidateChapterCache: () => {},
          syncWikiFtsAfterWrite: async () => {},
        },
      }),
    ).rejects.toThrow("disk full")

    expect(memFs.get(ch1Path)).toContain("重修第 1 章正文")
    const afterPartial = await loadBookOptimizationState(PROJECT)
    expect(afterPartial?.perChapter[1]?.status).toBe("accepted")
    expect(afterPartial?.perChapter[2]?.status).toBe("ready")

    // 2. 单独采纳第 2 章并触发 DEF-034 validation_failed 告警 -> ingestStatus 必须降级为 partial
    const accept2 = await acceptBookOptimizationDrafts(PROJECT, {
      chapterNumbers: [2],
      ingestAfterAccept: true,
      deps: {
        findChapterFileByNumber: async () => ch2Path,
        writeFileAtomic: async (path, content) => {
          memFs.set(path.replace(/\\/g, "/"), content)
        },
        invalidateChapterCache: () => {},
        syncWikiFtsAfterWrite: async () => {},
        ingestChapter: async (): Promise<IngestResult> => ({
          snapshot: {
            chapterNumber: 2,
            validationWarnings: [{ type: "validation_failed", message: "canon db offline" }],
          } as ChapterSnapshot,
        }),
      },
    })
    expect(accept2.accepted).toBe(1)
    expect(accept2.ingestResults).toEqual([
      { chapterNumber: 2, status: "partial", message: "canon db offline" },
    ])
  })

  it("DEF-W2-036/037/038/069: 规则损坏 fail-closed、平台期不覆写最佳稿、findChapter 抛错记 failed、损坏草稿/不可读章节记入 accept errors", async () => {
    const ch1Path = seedChapter(1, "原始正文：陈默推门望雨。")

    // 1. DEF-W2-036: book-rules.json 损坏 fail-closed 抛错且不污染 status.json 为 running
    await expect(
      runBookOptimization(PROJECT, {
        policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "all" },
        llmConfig: LLM,
        preflight: makePreflight([1]),
        deps: {
          loadBookRulesReadOnly: async () => ({
            loaded: false,
            rules: { version: "1.0", prohibitions: [], allowedDeviations: [] },
            loadError: "书籍规则 JSON 损坏",
          }),
        },
      }),
    ).rejects.toThrow("书籍规则 JSON 损坏")
    expect(await loadBookOptimizationState(PROJECT)).toBeNull()

    // 2. DEF-W2-037: 平台期候选（无改善且未通过）不得覆盖 bestContent/bestSnapshot
    const plateauRun = await runBookOptimization(PROJECT, {
      policy: {
        ...createBookOptimizationPresetPolicy("serial_threshold_repair"),
        scope: "all",
        maxRetriesPerChapter: 2,
      },
      llmConfig: LLM,
      preflight: makePreflight([1]),
      deps: {
        findChapterFileByNumber: async () => ch1Path,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => ({
          snapshot: ctx.content.includes("平台期改写")
            ? makeSnapshot({ p2Passed: false, sixDimMedian: 7.42, minDimensionScore: 7.0, overallPassed: false, failedReasons: ["略低"] })
            : makeSnapshot({ p2Passed: false, sixDimMedian: 7.4, minDimensionScore: 7.0, overallPassed: false, failedReasons: ["略低"] }),
        }),
        reviseChapter: async () => "平台期改写：无实质提升。",
      },
    })
    expect(plateauRun.manualReview).toBe(1)
    const draft1 = await loadBookOptimizationDraft(PROJECT, 1)
    expect(draft1?.candidateContent).toContain("原始正文：陈默推门望雨。")
    expect(draft1?.candidateContent).not.toContain("平台期改写")

    // 3. DEF-W2-038: findChapterFileByNumber 抛出异常时必须标记 failed 而非停留在 running
    const errRun = await runBookOptimization(PROJECT, {
      forceFresh: true,
      policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "all" },
      llmConfig: LLM,
      preflight: makePreflight([1]),
      deps: {
        findChapterFileByNumber: async () => {
          throw new Error("EIO: chapter dir scan failed")
        },
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
      },
    })
    expect(errRun.failed).toHaveLength(1)
    expect(errRun.failed[0].error).toContain("EIO: chapter dir scan failed")
    const errState = await loadBookOptimizationState(PROJECT)
    expect(errState?.perChapter[1]?.status).toBe("failed")

    // 4. DEF-W2-069: 损坏草稿 JSON 与正式章节不可读在 accept 结果中归入 errors 而非静默 skipped
    const ch2Path = seedChapter(2, "第二章原文。")
    await runBookOptimization(PROJECT, {
      forceFresh: true,
      policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "all" },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => ({
          snapshot: ctx.content.includes("合格稿")
            ? makeSnapshot({ overallPassed: true })
            : makeSnapshot({ p2Passed: false, sixDimMedian: 7.0, overallPassed: false, failedReasons: ["偏低"] }),
        }),
        reviseChapter: async (ctx) => `合格稿-${ctx.chapterNumber}`,
      },
    })
    // 破坏第 1 章草稿 JSON
    memFs.set(`${PROJECT}/.novel/book-optimization-drafts/1.json`, "{corrupt-json")
    const acceptErrRes = await acceptBookOptimizationDrafts(PROJECT, {
      chapterNumbers: [1, 2],
      ingestAfterAccept: false,
      deps: {
        findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
        readFile: async (p) => {
          if (p === ch2Path) throw new Error("EACCES: chapter locked")
          const val = memFs.get(p.replace(/\\/g, "/"))
          if (val === undefined) throw new Error(`ENOENT: ${p}`)
          return val
        },
      },
    })
    expect(acceptErrRes.accepted).toBe(0)
    expect(acceptErrRes.skipped).toBe(0)
    expect(acceptErrRes.errors).toEqual([
      expect.objectContaining({ chapterNumber: 1, reason: "draft_corrupt" }),
      expect.objectContaining({ chapterNumber: 2, reason: "chapter_read_error" }),
    ])
  })

  it("REV-013: CWE-22 路径白名单阻断越界 sourcePath、Zod 草稿校验防 TypeError、batchId 失配拦截与 forceFresh 清理旧草稿", async () => {
    // 1. 路径沙箱边界单测
    expect(isAllowedBookOptimizationChapterPath(PROJECT, `${PROJECT}/wiki/chapters/001.md`)).toBe(true)
    expect(isAllowedBookOptimizationChapterPath(PROJECT, `${PROJECT}/QM/chapters/vol1/001.md`)).toBe(true)
    expect(isAllowedBookOptimizationChapterPath("C:\\Novel", "c:/Novel/wiki/chapters/001.MD")).toBe(true)
    expect(isAllowedBookOptimizationChapterPath(PROJECT, `${PROJECT}/wiki/chapters`)).toBe(false)
    expect(isAllowedBookOptimizationChapterPath(PROJECT, `${PROJECT}/wiki/chapters/`)).toBe(false)
    expect(isAllowedBookOptimizationChapterPath(PROJECT, `${PROJECT}/wiki/chapters/001.txt`)).toBe(false)
    expect(isAllowedBookOptimizationChapterPath(PROJECT, `${PROJECT}/wiki/chapters/../../.novel/status.json`)).toBe(false)
    expect(isAllowedBookOptimizationChapterPath(PROJECT, `${PROJECT}/wiki/chapters/../characters/hero.md`)).toBe(false)
    expect(isAllowedBookOptimizationChapterPath(PROJECT, `${PROJECT}/wiki/chapters/sub/../001.md`)).toBe(false)
    expect(isAllowedBookOptimizationChapterPath(PROJECT, `${PROJECT}/wiki/chapters/%2e%2e/secret.md`)).toBe(false)
    expect(isAllowedBookOptimizationChapterPath(PROJECT, `${PROJECT}/wiki/chapters-evil/001.md`)).toBe(false)
    expect(isAllowedBookOptimizationChapterPath(PROJECT, `/other-novel/wiki/chapters/001.md`)).toBe(false)
    expect(isAllowedBookOptimizationChapterPath(PROJECT, `wiki/chapters/001.md`)).toBe(false)

    // 2. 草稿严格 Schema 校验：畸形 JSON 绝不抛 TypeError，统一返回 schema_mismatch
    const draft1Key = `${PROJECT}/.novel/book-optimization-drafts/1.json`
    const malformedPayloads = [
      "null",
      "[]",
      JSON.stringify({ schemaVersion: "book-optimization/1.0", chapterNumber: 1 }),
      JSON.stringify({
        schemaVersion: "book-optimization/1.0",
        batchId: "",
        chapterNumber: 1,
        sourcePath: `${PROJECT}/wiki/chapters/001.md`,
        title: "t",
        originalContent: "a",
        candidateContent: "b",
        before: makeSnapshot(),
        after: makeSnapshot(),
        retriesUsed: 1,
        status: "ready",
        degradedRollbackCount: 0,
        preserveMissing: ["ok"],
        repairNotes: [123],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    ]
    for (const payload of malformedPayloads) {
      memFs.set(draft1Key, payload)
      const loaded = await loadBookOptimizationDraftDetailed(PROJECT, 1)
      expect(loaded.artifact).toBeNull()
      expect(loaded.reason).toBe("schema_mismatch")
    }

    // 3. 端到端采纳拦截：篡改 sourcePath 越界 + 旧 batchId 草稿均被拒绝且零写盘
    const ch1Path = seedChapter(1, "第一章原文。")
    const ch2Path = seedChapter(2, "第二章原文。")
    await runBookOptimization(PROJECT, {
      policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "all" },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => ({
          snapshot: ctx.content.includes("优化版")
            ? makeSnapshot({ overallPassed: true })
            : makeSnapshot({ p2Passed: false, sixDimMedian: 7.0, overallPassed: false, failedReasons: ["偏低"] }),
        }),
        reviseChapter: async (ctx) => `优化版-${ctx.chapterNumber}`,
      },
    })

    // 篡改第 1 章草稿 sourcePath 为跨项目/穿越路径；篡改第 2 章草稿 batchId 为旧批次
    const d1 = JSON.parse(memFs.get(`${PROJECT}/.novel/book-optimization-drafts/1.json`)!) as Record<string, unknown>
    d1.sourcePath = `${PROJECT}/wiki/chapters/../../.novel/status.json`
    memFs.set(`${PROJECT}/.novel/book-optimization-drafts/1.json`, JSON.stringify(d1))

    const d2 = JSON.parse(memFs.get(`${PROJECT}/.novel/book-optimization-drafts/2.json`)!) as Record<string, unknown>
    d2.batchId = "stale-batch-id"
    memFs.set(`${PROJECT}/.novel/book-optimization-drafts/2.json`, JSON.stringify(d2))

    const statusBefore = memFs.get(`${PROJECT}/.novel/status.json`)
    const writeSpy = vi.fn(async (p: string, c: string) => {
      memFs.set(p.replace(/\\/g, "/"), c)
    })
    const acceptBlocked = await acceptBookOptimizationDrafts(PROJECT, {
      chapterNumbers: [1, 2],
      ingestAfterAccept: false,
      deps: {
        findChapterFileByNumber: async () => null,
        writeFileAtomic: writeSpy,
      },
    })
    expect(acceptBlocked.accepted).toBe(0)
    expect(writeSpy).not.toHaveBeenCalled()
    expect(memFs.get(`${PROJECT}/.novel/status.json`)).toBe(statusBefore)
    expect(acceptBlocked.errors).toEqual([
      expect.objectContaining({ chapterNumber: 1, reason: "invalid_chapter_path" }),
      expect.objectContaining({ chapterNumber: 2, reason: "draft_batch_mismatch" }),
    ])

    // 4. forceFresh 启动新批次时自动清理旧批次残留草稿（含未在新队列中的第 2 章旧草稿）
    await runBookOptimization(PROJECT, {
      forceFresh: true,
      policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "selected", selectedChapters: [1] },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async () => ch1Path,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async () => ({ snapshot: makeSnapshot({ overallPassed: true }) }),
      },
    })
    expect(memFs.has(`${PROJECT}/.novel/book-optimization-drafts/2.json`)).toBe(false)
  })

  it("REV-013: 批量采纳单次失效缓存与单次等待 FTS 同步，且中途写盘失败后仍对已落盘章节完成缓存/FTS/状态持久化与记忆摄取", async () => {
    const ch1Path = seedChapter(1, "旧文一。")
    const ch2Path = seedChapter(2, "旧文二。")
    const ch3Path = seedChapter(3, "旧文三。")

    await runBookOptimization(PROJECT, {
      policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "all" },
      llmConfig: LLM,
      preflight: makePreflight([1, 2, 3]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => `${PROJECT}/wiki/chapters/${String(n).padStart(3, "0")}.md`,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => ({
          snapshot: ctx.content.includes("精修")
            ? makeSnapshot({ overallPassed: true })
            : makeSnapshot({ p2Passed: false, sixDimMedian: 7.0, overallPassed: false, failedReasons: ["偏低"] }),
        }),
        reviseChapter: async (ctx) => `精修第 ${ctx.chapterNumber} 章正文。`,
      },
    })

    // 1. 正常采纳 2 章：invalidateChapterCache 仅调 1 次；syncWikiFtsAfterWrite 仅调 1 次且收到合并路径列表（失败不阻断）
    const invalidateSpy = vi.fn()
    const syncFtsSpy = vi.fn(async () => {
      throw new Error("sqlite busy (non-fatal)")
    })
    const okRes = await acceptBookOptimizationDrafts(PROJECT, {
      chapterNumbers: [1, 2],
      ingestAfterAccept: false,
      deps: {
        findChapterFileByNumber: async (_pp, n) => `${PROJECT}/wiki/chapters/${String(n).padStart(3, "0")}.md`,
        invalidateChapterCache: invalidateSpy,
        syncWikiFtsAfterWrite: syncFtsSpy,
      },
    })
    expect(okRes.accepted).toBe(2)
    expect(invalidateSpy).toHaveBeenCalledTimes(1)
    expect(syncFtsSpy).toHaveBeenCalledTimes(1)
    expect(syncFtsSpy).toHaveBeenCalledWith(PROJECT, [ch1Path, ch2Path])

    // 2. 重建新批次验证中途写盘失败（第 1 章成功、第 2 章抛 disk full）且 ingestAfterAccept=true
    seedChapter(1, "二次旧文一。")
    seedChapter(2, "二次旧文二。")
    await runBookOptimization(PROJECT, {
      forceFresh: true,
      policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "all" },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => `${PROJECT}/wiki/chapters/${String(n).padStart(3, "0")}.md`,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => ({
          snapshot: ctx.content.includes("精修二")
            ? makeSnapshot({ overallPassed: true })
            : makeSnapshot({ p2Passed: false, sixDimMedian: 7.0, overallPassed: false, failedReasons: ["偏低"] }),
        }),
        reviseChapter: async (ctx) => `精修二第 ${ctx.chapterNumber} 章。`,
      },
    })

    const partialInvalidate = vi.fn()
    const partialFts = vi.fn(async () => {})
    const partialIngest = vi.fn(async (): Promise<IngestResult> => ({
      snapshot: { chapterNumber: 1 } as ChapterSnapshot,
    }))
    await expect(
      acceptBookOptimizationDrafts(PROJECT, {
        chapterNumbers: [1, 2],
        ingestAfterAccept: true,
        deps: {
          findChapterFileByNumber: async (_pp, n) => `${PROJECT}/wiki/chapters/${String(n).padStart(3, "0")}.md`,
          writeFileAtomic: async (p, c) => {
            if (p.endsWith("002.md")) throw new Error("disk full")
            memFs.set(p.replace(/\\/g, "/"), c)
          },
          invalidateChapterCache: partialInvalidate,
          syncWikiFtsAfterWrite: partialFts,
          ingestChapter: partialIngest,
        },
      }),
    ).rejects.toThrow("disk full")

    expect(partialInvalidate).toHaveBeenCalledTimes(1)
    expect(partialFts).toHaveBeenCalledTimes(1)
    expect(partialFts).toHaveBeenCalledWith(PROJECT, [ch1Path])
    expect(partialIngest).toHaveBeenCalledTimes(1)
    expect(partialIngest).toHaveBeenCalledWith(PROJECT, ch1Path, undefined, undefined)
    const afterPartial = await loadBookOptimizationState(PROJECT)
    expect(afterPartial?.perChapter[1]?.status).toBe("accepted")
    expect(afterPartial?.perChapter[1]?.ingestStatus).toBe("ok")
    expect(afterPartial?.perChapter[2]?.status).toBe("ready")
    expect(memFs.get(ch3Path)).toContain("旧文三")
  })

  it("REV-014: 并发驳回、运行中并发采纳/驳回与并发丢弃均走锁内增量合并，绝不互相覆盖丢写", async () => {
    const ch1Path = seedChapter(1, "并发旧章一。")
    const ch2Path = seedChapter(2, "并发旧章二。")

    await runBookOptimization(PROJECT, {
      policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "all" },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => ({
          snapshot: ctx.content.includes("并发稿")
            ? makeSnapshot({ overallPassed: true })
            : makeSnapshot({ p2Passed: false, sixDimMedian: 7.0, overallPassed: false, failedReasons: ["偏低"] }),
        }),
        reviseChapter: async (ctx) => `并发稿-${ctx.chapterNumber}`,
      },
    })

    // 1. 两个并发 reject 同一批次不同章节 → 两者都必须保留
    const [r1, r2] = await Promise.all([
      rejectBookOptimizationDraft(PROJECT, 1),
      rejectBookOptimizationDraft(PROJECT, 2),
    ])
    expect(r1).toBe(true)
    expect(r2).toBe(true)
    const afterConcurrentReject = await loadBookOptimizationState(PROJECT)
    expect(afterConcurrentReject?.perChapter[1]?.status).toBe("rejected")
    expect(afterConcurrentReject?.perChapter[2]?.status).toBe("rejected")

    // 2. 调度器运行第 2 章期间，作者并发采纳已完成草稿的第 1 章 → 第 2 章落盘及批次收尾不得把第 1 章盖回 ready
    seedChapter(1, "热更新旧章一。")
    seedChapter(2, "热更新旧章二。")
    let releaseCh2!: () => void
    const ch2Gate = new Promise<void>((resolve) => {
      releaseCh2 = resolve
    })
    let ch2Started!: () => void
    const ch2StartedPromise = new Promise<void>((resolve) => {
      ch2Started = resolve
    })

    const runningPromise = runBookOptimization(PROJECT, {
      forceFresh: true,
      policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "all", executionOrder: "serial" },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => {
          if (ctx.chapterNumber === 2 && !ctx.content.includes("热修稿")) {
            ch2Started()
            await ch2Gate
          }
          return {
            snapshot: ctx.content.includes("热修稿")
              ? makeSnapshot({ overallPassed: true })
              : makeSnapshot({ p2Passed: false, sixDimMedian: 7.0, overallPassed: false, failedReasons: ["偏低"] }),
          }
        },
        reviseChapter: async (ctx) => `热修稿-${ctx.chapterNumber}`,
      },
    })

    await ch2StartedPromise
    const concurrentAccept = await acceptBookOptimizationDrafts(PROJECT, {
      chapterNumbers: [1],
      ingestAfterAccept: false,
      deps: {
        findChapterFileByNumber: async () => ch1Path,
        invalidateChapterCache: () => {},
        syncWikiFtsAfterWrite: async () => {},
      },
    })
    expect(concurrentAccept.accepted).toBe(1)

    releaseCh2()
    await runningPromise

    const finalAfterConcurrentAccept = await loadBookOptimizationState(PROJECT)
    expect(finalAfterConcurrentAccept?.phase).toBe("completed")
    expect(finalAfterConcurrentAccept?.perChapter[1]?.status).toBe("accepted")
    expect(finalAfterConcurrentAccept?.perChapter[2]?.status).toBe("ready")

    // 3. 运行中并发 discard → 调度器收尾不得复活已丢弃批次
    let releaseDiscardRun!: () => void
    const discardGate = new Promise<void>((resolve) => {
      releaseDiscardRun = resolve
    })
    let discardRunStarted!: () => void
    const discardRunStartedPromise = new Promise<void>((resolve) => {
      discardRunStarted = resolve
    })
    const discardRunPromise = runBookOptimization(PROJECT, {
      forceFresh: true,
      policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "selected", selectedChapters: [2] },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async () => ch2Path,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async () => {
          discardRunStarted()
          await discardGate
          return { snapshot: makeSnapshot({ overallPassed: true }) }
        },
      },
    })
    await discardRunStartedPromise
    expect(await discardBookOptimizationBatch(PROJECT)).toBe(true)
    releaseDiscardRun()
    await discardRunPromise

    const afterConcurrentDiscard = await loadBookOptimizationState(PROJECT)
    expect(afterConcurrentDiscard?.phase).toBe("idle")
    expect(afterConcurrentDiscard?.perChapter).toEqual({})
  })

  it("REV-035: 初次落盘 book_optimization 时写入诚实的 idle + superseded 引导基线而非伪造 completed/accepted", async () => {
    const policy = createBookOptimizationPresetPolicy("legacy_polish")
    const state = createBookOptimizationState({
      batchId: "bootstrap-check",
      queue: [1],
      policy,
      now: () => "2026-12-10T01:00:00.000Z",
    })
    await saveBookOptimizationState(PROJECT, state)

    const raw = memFs.get(`${PROJECT}/.novel/status.json`)
    expect(raw).toBeDefined()
    const parsed = JSON.parse(raw!)
    expect(parsed.status).toBe("idle")
    expect(parsed.current_task.status).toBe("idle")
    expect(parsed.draft.draft_id).toBe("book-optimization-bootstrap")
    expect(parsed.draft.file_path).toBe("")
    expect(parsed.draft.draft_status).toBe("superseded")
    expect(parsed.draft.draft_status).not.toBe("accepted")
    expect(parsed.book_optimization?.batchId).toBe("bootstrap-check")
  })

  it("REV-037: createChapterStatePersister 合并并发脏补丁显著减少 status.json 写入，且列表/丢弃采用有界并发直删", async () => {
    const policy = createBookOptimizationPresetPolicy("serial_threshold_repair")
    const baseState = createBookOptimizationState({
      batchId: "coalesce-batch",
      queue: Array.from({ length: 12 }, (_, i) => i + 1),
      policy,
      now: () => "2026-12-10T02:00:00.000Z",
    })
    await saveBookOptimizationState(PROJECT, baseState)

    const writeSpy = vi.mocked(fsCommands.writeFileAtomic)
    const initialWrites = writeSpy.mock.calls.filter(([p]) => String(p).endsWith("status.json")).length

    const persister = createChapterStatePersister(PROJECT, "coalesce-batch", () => "2026-12-10T02:01:00.000Z")
    // 同一轮并发刷入 12 章（含同章连续状态跃迁 running -> ready），应被脏补丁映射合并
    for (let ch = 1; ch <= 12; ch += 1) {
      persister.persistChapter(ch, {
        status: "running",
        attempts: 1,
        retriesUsed: 0,
        updatedAt: `2026-12-10T02:00:${String(ch).padStart(2, "0")}.000Z`,
      })
      persister.persistChapter(ch, {
        status: "ready",
        attempts: 1,
        retriesUsed: 1,
        updatedAt: `2026-12-10T02:01:${String(ch).padStart(2, "0")}.000Z`,
      })
    }
    const finalized = await persister.flushAndFinalize("completed", baseState)

    const statusWritesAfter =
      writeSpy.mock.calls.filter(([p]) => String(p).endsWith("status.json")).length - initialWrites
    // 24 次 persistChapter + 1 次 finalize：未合并需 25 次写入，合并后应 <= 4 次
    expect(statusWritesAfter).toBeLessThanOrEqual(4)
    expect(finalized.phase).toBe("completed")
    for (let ch = 1; ch <= 12; ch += 1) {
      expect(finalized.perChapter[ch]?.status).toBe("ready")
    }

    // 写入 10 份草稿并验证 listBookOptimizationDrafts 并发上限 <= 6 且按章号排序
    for (let ch = 1; ch <= 10; ch += 1) {
      await saveBookOptimizationDraft(PROJECT, {
        schemaVersion: "book-optimization/1.0",
        batchId: "coalesce-batch",
        chapterNumber: ch,
        sourcePath: `${PROJECT}/wiki/chapters/${String(ch).padStart(3, "0")}.md`,
        title: `第${ch}章`,
        originalContent: `原文-${ch}`,
        candidateContent: `新文-${ch}`,
        before: makeSnapshot({ overallPassed: false }),
        after: makeSnapshot({ overallPassed: true }),
        retriesUsed: 1,
        status: "ready",
        degradedRollbackCount: 0,
        preserveMissing: [],
        repairNotes: [],
        createdAt: "2026-12-10T02:00:00.000Z",
        updatedAt: "2026-12-10T02:01:00.000Z",
      })
    }

    let inFlightReads = 0
    let peakReads = 0
    const readSpy = vi.mocked(fsCommands.readFile)
    const origRead = readSpy.getMockImplementation()
    readSpy.mockImplementation(async (path: string) => {
      inFlightReads += 1
      peakReads = Math.max(peakReads, inFlightReads)
      await new Promise((r) => setTimeout(r, 5))
      try {
        return await origRead!(path)
      } finally {
        inFlightReads -= 1
      }
    })
    try {
      const listed = await listBookOptimizationDrafts(PROJECT, "coalesce-batch")
      expect(listed.map((d) => d.chapterNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
      expect(peakReads).toBeGreaterThan(1)
      expect(peakReads).toBeLessThanOrEqual(6)
    } finally {
      if (origRead) readSpy.mockImplementation(origRead)
    }

    // discardBookOptimizationBatch 直接 deleteFile（不逐文件 fileExists），且容忍部分缺失 ENOENT
    const existsSpy = vi.mocked(fsCommands.fileExists)
    const deleteSpy = vi.mocked(fsCommands.deleteFile)
    const origDelete = deleteSpy.getMockImplementation()
    existsSpy.mockClear()
    deleteSpy.mockImplementation(async (path: string) => {
      const key = path.replace(/\\/g, "/")
      if (!memFs.has(key)) throw new Error(`ENOENT: ${key}`)
      memFs.delete(key)
    })
    try {
      const discarded = await discardBookOptimizationBatch(PROJECT)
      expect(discarded).toBe(true)
      expect(existsSpy).not.toHaveBeenCalled()
      expect(await listBookOptimizationDrafts(PROJECT)).toEqual([])
    } finally {
      if (origDelete) deleteSpy.mockImplementation(origDelete)
    }
  })

  it("CONFIRM-004: 瞬态 status.json 写盘失败不丢弃章节终态补丁，flushAndFinalize 自动重放并保留 accepted 保护", async () => {
    const ch1Path = `${PROJECT}/wiki/chapters/001.md`
    memFs.set(ch1Path, "# 第一章\n原文内容")
    const writeSpy = vi.mocked(fsCommands.writeFileAtomic)
    const origWrite = writeSpy.getMockImplementation()
    let statusWrites = 0
    writeSpy.mockImplementation(async (path: string, content: string) => {
      if (path.replace(/\\/g, "/").endsWith("/.novel/status.json")) {
        statusWrites += 1
        // 制造第 2 次（章节 ready 补丁）瞬态写入失败；后续重试与终态写入成功
        if (statusWrites === 2) {
          throw new Error("EIO: transient status.json lock failure")
        }
      }
      return origWrite!(path, content)
    })

    try {
      const policy = createBookOptimizationPresetPolicy("serial_threshold_repair")
      const summary = await runBookOptimization(PROJECT, {
        forceFresh: true,
        policy: { ...policy, scope: "selected", selectedChapters: [1] },
        llmConfig: LLM,
        preflight: makePreflight([1]),
        deps: {
          findChapterFileByNumber: async () => ch1Path,
          loadBookRulesReadOnly: async () => ({
            loaded: false,
            rules: { version: "1.0", prohibitions: [], allowedDeviations: [] },
          }),
          evaluateChapter: async ({ content }) =>
            content.includes("瞬态修复稿")
              ? { snapshot: makeSnapshot({ overallPassed: true, p1Passed: true, p1ErrorCount: 0 }) }
              : { snapshot: makeSnapshot({ overallPassed: false, p1Passed: false, p1ErrorCount: 1 }) },
          reviseChapter: async () => "瞬态修复稿",
        },
      })
      expect(summary.phase).toBe("completed")
      expect(summary.ready).toBe(1)
      const persisted = await loadBookOptimizationState(PROJECT)
      expect(persisted?.phase).toBe("completed")
      expect(persisted?.perChapter[1]?.status).toBe("ready")

      // 再验证 accepted 终态保护：重放 failedPatches 时绝不覆盖磁盘上已 accepted 的章节
      const baseState = createBookOptimizationState({
        batchId: "accepted-protect-batch",
        queue: [1, 2],
        policy,
        now: () => "2026-12-10T03:00:00.000Z",
      })
      await saveBookOptimizationState(PROJECT, baseState)
      let protectFailuresRemaining = 2
      writeSpy.mockImplementation(async (path: string, content: string) => {
        if (protectFailuresRemaining > 0 && path.replace(/\\/g, "/").endsWith("/.novel/status.json")) {
          protectFailuresRemaining -= 1
          throw new Error("EIO: transient failure on protect batch")
        }
        return origWrite!(path, content)
      })
      const persister = createChapterStatePersister(PROJECT, "accepted-protect-batch", () => "2026-12-10T03:01:00.000Z")
      persister.persistChapter(1, { status: "ready", attempts: 1, retriesUsed: 1, updatedAt: "2026-12-10T03:00:10.000Z" })
      persister.persistChapter(2, { status: "ready", attempts: 1, retriesUsed: 1, updatedAt: "2026-12-10T03:00:10.000Z" })
      // 等待两轮瞬态失败都落入 failedPatches，再在磁盘上把第 1 章标记为 accepted
      await new Promise((r) => setTimeout(r, 20))
      await saveBookOptimizationState(PROJECT, {
        ...baseState,
        perChapter: {
          ...baseState.perChapter,
          1: { status: "accepted", attempts: 1, retriesUsed: 1, updatedAt: "2026-12-10T03:00:20.000Z" },
        },
      })
      const reconciled = await persister.flushAndFinalize("completed", baseState)
      expect(reconciled.perChapter[1]?.status).toBe("accepted")
      expect(reconciled.perChapter[2]?.status).toBe("ready")
    } finally {
      if (origWrite) writeSpy.mockImplementation(origWrite)
    }
  })

  it("REV2-001: forceFresh=false 在空队列或已完成/部分批次存在未采纳草稿（ready/manual_review）时绝不静默清空草稿或覆写 status.json", async () => {
    const ch1Path = seedChapter(1, "第一章原文：雨夜初逢。")
    const ch2Path = seedChapter(2, "第二章原文：桥头惊变。")
    const ch3Path = seedChapter(3, "第三章原文：风起云涌。")

    // 1. 先产出包含 ready（第 1 章）与 manual_review（第 2 章）的已完成批次
    const firstSummary = await runBookOptimization(PROJECT, {
      policy: {
        ...createBookOptimizationPresetPolicy("serial_threshold_repair"),
        scope: "all",
        maxRetriesPerChapter: 1,
      },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => {
          if (ctx.chapterNumber === 1) {
            return {
              snapshot: ctx.content.includes("达标稿-1")
                ? makeSnapshot({ overallPassed: true, sixDimMedian: 9.0 })
                : makeSnapshot({ p2Passed: false, sixDimMedian: 7.2, overallPassed: false, failedReasons: ["偏低"] }),
            }
          }
          return {
            snapshot: ctx.content.includes("人工审阅稿-2")
              ? makeSnapshot({ p2Passed: false, sixDimMedian: 8.1, overallPassed: false, failedReasons: ["仍略低"] })
              : makeSnapshot({ p2Passed: false, sixDimMedian: 7.2, overallPassed: false, failedReasons: ["偏低"] }),
          }
        },
        reviseChapter: async (ctx) => (ctx.chapterNumber === 1 ? "达标稿-1" : "人工审阅稿-2"),
      },
    })
    expect(firstSummary.phase).toBe("completed")
    expect(firstSummary.ready).toBe(1)
    expect(firstSummary.manualReview).toBe(1)

    const statusBefore = memFs.get(`${PROJECT}/.novel/status.json`)
    const draft1Before = memFs.get(`${PROJECT}/.novel/book-optimization-drafts/1.json`)
    const draft2Before = memFs.get(`${PROJECT}/.novel/book-optimization-drafts/2.json`)
    expect(statusBefore).toBeDefined()
    expect(draft1Before).toBeDefined()
    expect(draft2Before).toBeDefined()

    const evalSpy = vi.fn(async () => ({ snapshot: makeSnapshot({ overallPassed: true }) }))

    // 2. forceFresh=false 且 selection.admitted 为空 -> 必须拒绝且不得删除草稿或覆写 status.json
    let emptyAdmittedErr: unknown = null
    try {
      await runBookOptimization(PROJECT, {
        forceFresh: false,
        policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "flagged" },
        llmConfig: LLM,
        preflight: makePreflight([]),
        deps: {
          findChapterFileByNumber: async () => ch3Path,
          loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
          evaluateChapter: evalSpy,
        },
      })
    } catch (err) {
      emptyAdmittedErr = err
    }
    expect(emptyAdmittedErr).toBeInstanceOf(BookOptimizationUnacceptedDraftsError)
    expect((emptyAdmittedErr as BookOptimizationUnacceptedDraftsError).code).toBe("UNACCEPTED_BOOK_OPTIMIZATION_DRAFTS")
    expect((emptyAdmittedErr as BookOptimizationUnacceptedDraftsError).chapters).toEqual([1, 2])
    expect(evalSpy).not.toHaveBeenCalled()
    expect(memFs.get(`${PROJECT}/.novel/status.json`)).toBe(statusBefore)
    expect(memFs.get(`${PROJECT}/.novel/book-optimization-drafts/1.json`)).toBe(draft1Before)
    expect(memFs.get(`${PROJECT}/.novel/book-optimization-drafts/2.json`)).toBe(draft2Before)

    // 3. forceFresh 未显式开启（默认 false）且 selection.admitted 非空 -> 同样拦截，保护旧草稿
    let nonEmptyAdmittedErr: unknown = null
    try {
      await runBookOptimization(PROJECT, {
        policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "selected", selectedChapters: [3] },
        llmConfig: LLM,
        preflight: makePreflight([1, 2, 3]),
        deps: {
          findChapterFileByNumber: async () => ch3Path,
          loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
          evaluateChapter: evalSpy,
        },
      })
    } catch (err) {
      nonEmptyAdmittedErr = err
    }
    expect(nonEmptyAdmittedErr).toBeInstanceOf(BookOptimizationUnacceptedDraftsError)
    expect((nonEmptyAdmittedErr as BookOptimizationUnacceptedDraftsError).chapters).toEqual([1, 2])
    expect(evalSpy).not.toHaveBeenCalled()
    expect(memFs.get(`${PROJECT}/.novel/status.json`)).toBe(statusBefore)
    expect(memFs.get(`${PROJECT}/.novel/book-optimization-drafts/1.json`)).toBe(draft1Before)
    expect(memFs.get(`${PROJECT}/.novel/book-optimization-drafts/2.json`)).toBe(draft2Before)

    // 4. 部分采纳（仅采纳第 1 章，第 2 章仍为 manual_review）后，默认 forceFresh=false 仍必须保护第 2 章草稿
    const partialAccept = await acceptBookOptimizationDrafts(PROJECT, {
      chapterNumbers: [1],
      ingestAfterAccept: false,
      deps: {
        findChapterFileByNumber: async () => ch1Path,
        invalidateChapterCache: () => {},
        syncWikiFtsAfterWrite: async () => {},
      },
    })
    expect(partialAccept.accepted).toBe(1)
    const statusAfterPartialAccept = memFs.get(`${PROJECT}/.novel/status.json`)

    let partialBatchErr: unknown = null
    try {
      await runBookOptimization(PROJECT, {
        forceFresh: false,
        policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "selected", selectedChapters: [3] },
        llmConfig: LLM,
        preflight: makePreflight([1, 2, 3]),
        deps: {
          findChapterFileByNumber: async () => ch3Path,
          loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
          evaluateChapter: evalSpy,
        },
      })
    } catch (err) {
      partialBatchErr = err
    }
    expect(partialBatchErr).toBeInstanceOf(BookOptimizationUnacceptedDraftsError)
    expect((partialBatchErr as BookOptimizationUnacceptedDraftsError).chapters).toEqual([2])
    expect(memFs.get(`${PROJECT}/.novel/status.json`)).toBe(statusAfterPartialAccept)
    expect(memFs.get(`${PROJECT}/.novel/book-optimization-drafts/2.json`)).toBe(draft2Before)

    // 5. 即使 forceFresh=true，当 selection.admitted 为空时也绝不清空既有草稿或覆写 status.json
    const emptyFreshSummary = await runBookOptimization(PROJECT, {
      forceFresh: true,
      policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "flagged" },
      llmConfig: LLM,
      preflight: makePreflight([]),
      deps: {
        findChapterFileByNumber: async () => ch3Path,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: evalSpy,
      },
    })
    expect(emptyFreshSummary.total).toBe(0)
    expect(emptyFreshSummary.phase).toBe("completed")
    expect(memFs.get(`${PROJECT}/.novel/status.json`)).toBe(statusAfterPartialAccept)
    expect(memFs.get(`${PROJECT}/.novel/book-optimization-drafts/2.json`)).toBe(draft2Before)

    // 6. 显式传入 forceFresh=true 且队列非空时，正常清理旧草稿并启动新批次
    const freshSummary = await runBookOptimization(PROJECT, {
      forceFresh: true,
      policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "selected", selectedChapters: [3] },
      llmConfig: LLM,
      preflight: makePreflight([1, 2, 3]),
      deps: {
        findChapterFileByNumber: async () => ch3Path,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async () => ({ snapshot: makeSnapshot({ overallPassed: true }) }),
      },
    })
    expect(freshSummary.phase).toBe("completed")
    expect(freshSummary.batchId).not.toBe(firstSummary.batchId)
    expect(freshSummary.passed).toBe(1)
    expect(memFs.has(`${PROJECT}/.novel/book-optimization-drafts/1.json`)).toBe(false)
    expect(memFs.has(`${PROJECT}/.novel/book-optimization-drafts/2.json`)).toBe(false)
    const freshState = await loadBookOptimizationState(PROJECT)
    expect(freshState?.batchId).toBe(freshSummary.batchId)
    expect(freshState?.queue).toEqual([3])
    expect(freshState?.perChapter[3]?.status).toBe("passed")
  })

  it("REV2-001: 磁盘孤立未采纳草稿（含 status.json 缺失或 phase=failed）受默认保护；全部驳回/采纳后允许无 forceFresh 开启新批次", async () => {
    const ch1Path = seedChapter(1, "孤立测试章一。")
    const ch2Path = seedChapter(2, "孤立测试章二。")

    // 1. status.json 缺失但磁盘仍存在合法草稿 -> forceFresh=false 必须阻断并保留草稿
    await saveBookOptimizationDraft(PROJECT, {
      schemaVersion: "book-optimization/1.0",
      batchId: "orphan-batch",
      chapterNumber: 1,
      sourcePath: ch1Path,
      title: "第 1 章",
      originalContent: "孤立测试章一。",
      candidateContent: "已修孤立测试章一。",
      before: makeSnapshot({ overallPassed: false }),
      after: makeSnapshot({ overallPassed: true }),
      retriesUsed: 1,
      status: "ready",
      degradedRollbackCount: 0,
      preserveMissing: [],
      repairNotes: ["第 1 轮：达标"],
      createdAt: "2026-12-10T04:00:00.000Z",
      updatedAt: "2026-12-10T04:01:00.000Z",
    })

    await expect(
      runBookOptimization(PROJECT, {
        forceFresh: false,
        policy: { ...createBookOptimizationPresetPolicy("serial_threshold_repair"), scope: "selected", selectedChapters: [2] },
        llmConfig: LLM,
        preflight: makePreflight([1, 2]),
        deps: {
          findChapterFileByNumber: async () => ch2Path,
          loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
          evaluateChapter: async () => ({ snapshot: makeSnapshot({ overallPassed: true }) }),
        },
      }),
    ).rejects.toThrow(BookOptimizationUnacceptedDraftsError)
    expect(memFs.has(`${PROJECT}/.novel/book-optimization-drafts/1.json`)).toBe(true)

    // 2. phase=failed 且无剩余可续跑章但保留 ready 草稿 -> forceFresh=false 同样拦截
    const failedPolicy = createBookOptimizationPresetPolicy("serial_threshold_repair")
    await saveBookOptimizationState(PROJECT, {
      schemaVersion: "book-optimization/1.0",
      batchId: "orphan-batch",
      phase: "failed",
      policy: failedPolicy,
      startedAt: "2026-12-10T04:00:00.000Z",
      updatedAt: "2026-12-10T04:01:00.000Z",
      queue: [1],
      perChapter: {
        1: { status: "ready", attempts: 1, retriesUsed: 1, updatedAt: "2026-12-10T04:01:00.000Z" },
      },
    })
    await expect(
      runBookOptimization(PROJECT, {
        forceFresh: false,
        policy: { ...failedPolicy, scope: "selected", selectedChapters: [2] },
        llmConfig: LLM,
        preflight: makePreflight([1, 2]),
        deps: {
          findChapterFileByNumber: async () => ch2Path,
          loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
          evaluateChapter: async () => ({ snapshot: makeSnapshot({ overallPassed: true }) }),
        },
      }),
    ).rejects.toThrow(BookOptimizationUnacceptedDraftsError)
    expect(memFs.has(`${PROJECT}/.novel/book-optimization-drafts/1.json`)).toBe(true)

    // 3. 驳回第 1 章（审计草稿仍留盘，但已无未采纳草稿）后：
    //    3a. 空队列运行不清理审计草稿、不覆写 status.json
    expect(await rejectBookOptimizationDraft(PROJECT, 1)).toBe(true)
    const statusAfterReject = memFs.get(`${PROJECT}/.novel/status.json`)
    const emptyAfterReject = await runBookOptimization(PROJECT, {
      forceFresh: false,
      policy: { ...failedPolicy, scope: "flagged" },
      llmConfig: LLM,
      preflight: makePreflight([]),
      deps: {
        findChapterFileByNumber: async () => ch2Path,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
      },
    })
    expect(emptyAfterReject.total).toBe(0)
    expect(memFs.get(`${PROJECT}/.novel/status.json`)).toBe(statusAfterReject)
    expect(memFs.has(`${PROJECT}/.novel/book-optimization-drafts/1.json`)).toBe(true)

    //    3b. 非空队列运行（无 forceFresh）可正常启动新批次并清理已终结旧批次的过期草稿
    const nextSummary = await runBookOptimization(PROJECT, {
      forceFresh: false,
      policy: { ...failedPolicy, scope: "selected", selectedChapters: [2] },
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async () => ch2Path,
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async () => ({ snapshot: makeSnapshot({ overallPassed: true }) }),
      },
    })
    expect(nextSummary.phase).toBe("completed")
    expect(nextSummary.passed).toBe(1)
    expect(nextSummary.batchId).not.toBe("orphan-batch")
    expect(memFs.has(`${PROJECT}/.novel/book-optimization-drafts/1.json`)).toBe(false)
  })

  it("REV2-004: resumeBookOptimizationState 与 normalizeBookOptimizationQueue 强制归一化篡改策略并去重截断队列至硬顶 60", () => {
    const oversizedRawQueue = [1, 1, 2, 0, -5, 2, ...Array.from({ length: 80 }, (_, i) => i + 3)]
    expect(normalizeBookOptimizationQueue(oversizedRawQueue)).toHaveLength(BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP)
    expect(normalizeBookOptimizationQueue(oversizedRawQueue).slice(0, 4)).toEqual([1, 2, 3, 4])

    const tamperedState: BookOptimizationState = {
      schemaVersion: "book-optimization/1.0",
      batchId: "tampered-resume-batch",
      phase: "paused",
      policy: {
        ...createBookOptimizationPresetPolicy("legacy_polish"),
        p0: { requireZeroErrors: true, factLockMode: "consistency_repair" },
        p1: { mode: "block", maxSlopPenalty: 99, useDeAiSkill: true },
        p2: { enabled: true, targetMedianScore: 15, minDimensionScore: 9.8 },
        maxRetriesPerChapter: 99,
        minGain: 9,
        maxChaptersPerRun: 500,
        executionOrder: "concurrent",
        concurrency: 99,
        extraInstruction: "超长指令".repeat(500),
      },
      startedAt: "2026-12-10T05:00:00.000Z",
      updatedAt: "2026-12-10T05:01:00.000Z",
      queue: oversizedRawQueue,
      perChapter: {
        1: { status: "running", attempts: 1, retriesUsed: 0 },
        2: { status: "passed", attempts: 1, retriesUsed: 0 },
      },
    }

    const resumed = resumeBookOptimizationState(tamperedState, () => "2026-12-10T05:02:00.000Z")
    expect(resumed.phase).toBe("running")
    expect(resumed.policy.p0.factLockMode).toBe("consistency_repair")
    expect(resumed.policy.executionOrder).toBe("serial")
    expect(resumed.policy.concurrency).toBe(1)
    expect(resumed.policy.maxRetriesPerChapter).toBe(BOOK_OPTIMIZATION_MAX_RETRIES_HARD_CAP)
    expect(resumed.policy.maxChaptersPerRun).toBe(BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP)
    expect(resumed.policy.p1.maxSlopPenalty).toBe(10)
    expect(resumed.policy.p2.targetMedianScore).toBe(9.5)
    expect(resumed.policy.p2.minDimensionScore).toBe(9.5)
    expect(resumed.policy.minGain).toBe(2)
    expect(resumed.policy.extraInstruction?.length).toBe(BOOK_OPTIMIZATION_EXTRA_INSTRUCTION_MAX_LENGTH)
    expect(resumed.queue).toHaveLength(BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP)
    expect(new Set(resumed.queue).size).toBe(BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP)
    expect(resumed.perChapter[1]?.status).toBe("pending")
    expect(deriveRemainingOptimizationQueue(resumed)).not.toContain(2)
    expect(deriveRemainingOptimizationQueue(resumed)).toHaveLength(BOOK_OPTIMIZATION_MAX_CHAPTERS_HARD_CAP - 1)
  })

  it("REV2-004: runBookOptimization 续跑分支对磁盘重复队列去重、串行守卫 consistency_repair，并对越界持久化状态 fail-closed", async () => {
    const ch1Path = seedChapter(1, "续跑第一章原文。")
    const ch2Path = seedChapter(2, "续跑第二章原文。")
    const ch3Path = seedChapter(3, "续跑第三章原文。")

    // 1. 磁盘持久化含重复章节号的 paused 状态（数量 <= 60 合法），续跑时必须去重且严格串行执行
    const repairPolicy = createBookOptimizationPresetPolicy("legacy_polish")
    await saveBookOptimizationState(PROJECT, {
      schemaVersion: "book-optimization/1.0",
      batchId: "resume-dedup-serial-batch",
      phase: "paused",
      policy: repairPolicy,
      startedAt: "2026-12-10T06:00:00.000Z",
      updatedAt: "2026-12-10T06:01:00.000Z",
      queue: [1, 1, 2, 2, 3, 2],
      perChapter: {
        1: { status: "passed", attempts: 1, retriesUsed: 0 },
      },
    })

    // 注意：直接覆盖写入 memFs 以模拟绕过 saveBookOptimizationState 的磁盘重复 queue
    const statusPath = `${PROJECT}/.novel/status.json`
    const rawStatus = JSON.parse(memFs.get(statusPath)!) as { book_optimization: BookOptimizationState }
    rawStatus.book_optimization.queue = [1, 1, 2, 2, 3, 2]
    memFs.set(statusPath, JSON.stringify(rawStatus))

    let inFlight = 0
    let maxInFlight = 0
    const evaluatedChapters: number[] = []
    const summary = await runBookOptimization(PROJECT, {
      policy: {
        ...createBookOptimizationPresetPolicy("serial_threshold_repair"),
        executionOrder: "concurrent",
        concurrency: BOOK_OPTIMIZATION_CONCURRENCY_MAX,
      },
      llmConfig: LLM,
      preflight: makePreflight([1, 2, 3]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : n === 2 ? ch2Path : ch3Path),
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: async (ctx) => {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          evaluatedChapters.push(ctx.chapterNumber)
          await new Promise((r) => setTimeout(r, 15))
          inFlight -= 1
          return { snapshot: makeSnapshot({ overallPassed: true }) }
        },
      },
    })

    expect(summary.batchId).toBe("resume-dedup-serial-batch")
    expect(summary.total).toBe(3)
    expect(maxInFlight).toBe(1)
    expect(evaluatedChapters).toEqual([2, 3])
    const finalPersisted = await loadBookOptimizationState(PROJECT)
    expect(finalPersisted?.queue).toEqual([1, 2, 3])

    // 2. 磁盘被篡改为越界 policy/queue（如 consistency_repair + concurrent 或 queue > 60）时，loadBookOptimizationState 必须 fail-closed 返回 null
    const tamperedDisk = JSON.parse(memFs.get(statusPath)!) as { book_optimization: Record<string, unknown> }
    tamperedDisk.book_optimization.policy = {
      ...repairPolicy,
      executionOrder: "concurrent",
      concurrency: 3,
    }
    memFs.set(statusPath, JSON.stringify(tamperedDisk))
    expect(await loadBookOptimizationState(PROJECT)).toBeNull()
  })

  it("CONF-NEW-02: 续跑期间若批次被并发丢弃、并发替换为运行中批次或出现磁盘孤儿草稿，锁内必须 fail-closed 绝不复活或覆盖", async () => {
    const ch1Path = seedChapter(1, "并发续跑第一章。")
    const ch2Path = seedChapter(2, "并发续跑第二章。")
    const basePolicy = createBookOptimizationPresetPolicy("serial_threshold_repair")

    // 场景 1：resolveInitialBatchState 读到 paused 批次，在 loadBookRulesReadOnly 期间被并发 discard 为 phase="idle"
    await saveBookOptimizationState(PROJECT, {
      schemaVersion: "book-optimization/1.0",
      batchId: "race-discard-batch",
      phase: "paused",
      policy: basePolicy,
      startedAt: "2026-12-11T01:00:00.000Z",
      updatedAt: "2026-12-11T01:01:00.000Z",
      queue: [1, 2],
      perChapter: {
        1: { status: "passed", attempts: 1, retriesUsed: 0 },
      },
    })
    const evalSpy = vi.fn(async () => ({ snapshot: makeSnapshot({ overallPassed: true }) }))
    const discardedSummary = await runBookOptimization(PROJECT, {
      policy: basePolicy,
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
        loadBookRulesReadOnly: async () => {
          await discardBookOptimizationBatch(PROJECT)
          return { loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }
        },
        evaluateChapter: evalSpy,
      },
    })
    expect(discardedSummary.phase).toBe("idle")
    expect(evalSpy).not.toHaveBeenCalled()
    const persistedAfterDiscard = await loadBookOptimizationState(PROJECT)
    expect(persistedAfterDiscard?.phase).toBe("idle")
    expect(persistedAfterDiscard?.perChapter).toEqual({})

    // 场景 2：续跑加载规则期间，另一个并发批次已抢先启动（batchId 变化且 phase="running"）→ 抛出冲突错误且不覆盖新批次
    await saveBookOptimizationState(PROJECT, {
      schemaVersion: "book-optimization/1.0",
      batchId: "race-old-batch",
      phase: "paused",
      policy: basePolicy,
      startedAt: "2026-12-11T02:00:00.000Z",
      updatedAt: "2026-12-11T02:01:00.000Z",
      queue: [1, 2],
      perChapter: { 1: { status: "passed", attempts: 1, retriesUsed: 0 } },
    })
    await expect(
      runBookOptimization(PROJECT, {
        policy: basePolicy,
        llmConfig: LLM,
        preflight: makePreflight([1, 2]),
        deps: {
          findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
          loadBookRulesReadOnly: async () => {
            await saveBookOptimizationState(PROJECT, {
              schemaVersion: "book-optimization/1.0",
              batchId: "race-concurrent-live-batch",
              phase: "running",
              policy: basePolicy,
              startedAt: "2026-12-11T02:02:00.000Z",
              updatedAt: "2026-12-11T02:02:00.000Z",
              queue: [2],
              perChapter: {},
            })
            return { loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }
          },
          evaluateChapter: evalSpy,
        },
      }),
    ).rejects.toThrow("整书优化已有运行中的并发批次")
    const afterConcurrentRun = await loadBookOptimizationState(PROJECT)
    expect(afterConcurrentRun?.batchId).toBe("race-concurrent-live-batch")
    expect(afterConcurrentRun?.phase).toBe("running")

    // 场景 3：续跑加载规则期间，status.json 被替换为另一批次且存在未采纳草稿（batchId 变化且 phase="completed"）→ 抛出 BookOptimizationUnacceptedDraftsError
    await saveBookOptimizationState(PROJECT, {
      schemaVersion: "book-optimization/1.0",
      batchId: "race-stale-batch",
      phase: "paused",
      policy: basePolicy,
      startedAt: "2026-12-11T03:00:00.000Z",
      updatedAt: "2026-12-11T03:01:00.000Z",
      queue: [1, 2],
      perChapter: { 1: { status: "passed", attempts: 1, retriesUsed: 0 } },
    })
    await expect(
      runBookOptimization(PROJECT, {
        policy: basePolicy,
        llmConfig: LLM,
        preflight: makePreflight([1, 2]),
        deps: {
          findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
          loadBookRulesReadOnly: async () => {
            await saveBookOptimizationState(PROJECT, {
              schemaVersion: "book-optimization/1.0",
              batchId: "race-other-completed-batch",
              phase: "completed",
              policy: basePolicy,
              startedAt: "2026-12-11T03:02:00.000Z",
              updatedAt: "2026-12-11T03:03:00.000Z",
              queue: [2],
              perChapter: { 2: { status: "ready", attempts: 1, retriesUsed: 1 } },
            })
            return { loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }
          },
          evaluateChapter: evalSpy,
        },
      }),
    ).rejects.toBeInstanceOf(BookOptimizationUnacceptedDraftsError)
    const afterUnacceptedBlock = await loadBookOptimizationState(PROJECT)
    expect(afterUnacceptedBlock?.batchId).toBe("race-other-completed-batch")
    expect(afterUnacceptedBlock?.perChapter[2]?.status).toBe("ready")
    expect(evalSpy).not.toHaveBeenCalled()

    // 场景 4（CONF-NEW-02-R1）：续跑加载规则期间，批次被替换为无未采纳草稿的非 running 新批次（全部 passed）或 status.json 被删 → fail-closed 绝不复活旧批次
    await saveBookOptimizationState(PROJECT, {
      schemaVersion: "book-optimization/1.0",
      batchId: "race-stale-a",
      phase: "paused",
      policy: basePolicy,
      startedAt: "2026-12-11T04:00:00.000Z",
      updatedAt: "2026-12-11T04:01:00.000Z",
      queue: [1, 2],
      perChapter: { 1: { status: "passed", attempts: 1, retriesUsed: 0 } },
    })
    await expect(
      runBookOptimization(PROJECT, {
        policy: basePolicy,
        llmConfig: LLM,
        preflight: makePreflight([1, 2]),
        deps: {
          findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
          loadBookRulesReadOnly: async () => {
            await saveBookOptimizationState(PROJECT, {
              schemaVersion: "book-optimization/1.0",
              batchId: "race-fresh-b-passed",
              phase: "completed",
              policy: basePolicy,
              startedAt: "2026-12-11T04:02:00.000Z",
              updatedAt: "2026-12-11T04:03:00.000Z",
              queue: [1, 2],
              perChapter: {
                1: { status: "passed", attempts: 1, retriesUsed: 0 },
                2: { status: "passed", attempts: 1, retriesUsed: 0 },
              },
            })
            return { loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }
          },
          evaluateChapter: evalSpy,
        },
      }),
    ).rejects.toThrow("整书优化待续跑批次已被并发替换或清理")
    const afterReplacedPassed = await loadBookOptimizationState(PROJECT)
    expect(afterReplacedPassed?.batchId).toBe("race-fresh-b-passed")
    expect(afterReplacedPassed?.phase).toBe("completed")

    // 场景 4b：续跑加载规则期间 status.json 被并发删除 → 同样 fail-closed 不复活旧批次
    await saveBookOptimizationState(PROJECT, {
      schemaVersion: "book-optimization/1.0",
      batchId: "race-deleted-status",
      phase: "paused",
      policy: basePolicy,
      startedAt: "2026-12-11T04:10:00.000Z",
      updatedAt: "2026-12-11T04:11:00.000Z",
      queue: [1, 2],
      perChapter: { 1: { status: "passed", attempts: 1, retriesUsed: 0 } },
    })
    await expect(
      runBookOptimization(PROJECT, {
        policy: basePolicy,
        llmConfig: LLM,
        preflight: makePreflight([1, 2]),
        deps: {
          findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
          loadBookRulesReadOnly: async () => {
            memFs.delete(`${PROJECT}/.novel/status.json`)
            return { loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }
          },
          evaluateChapter: evalSpy,
        },
      }),
    ).rejects.toThrow("整书优化待续跑批次已被并发替换或清理")
    expect(await loadBookOptimizationState(PROJECT)).toBeNull()

    // 场景 5（CONF-NEW-02-R2）：同一 paused batchId 两个并发续跑调用 → 第二个命中同批次 running 互斥守卫，绝不重置第一个的在途章节
    await saveBookOptimizationState(PROJECT, {
      schemaVersion: "book-optimization/1.0",
      batchId: "race-double-resume",
      phase: "paused",
      policy: basePolicy,
      startedAt: "2026-12-11T05:00:00.000Z",
      updatedAt: "2026-12-11T05:01:00.000Z",
      queue: [1, 2],
      perChapter: { 1: { status: "passed", attempts: 1, retriesUsed: 0 } },
    })
    await expect(
      runBookOptimization(PROJECT, {
        policy: basePolicy,
        llmConfig: LLM,
        preflight: makePreflight([1, 2]),
        deps: {
          findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
          loadBookRulesReadOnly: async () => {
            // 模拟第一个并发续跑者已抢先持锁把同 batchId 置为 running 且开始执行第 2 章
            await saveBookOptimizationState(PROJECT, {
              schemaVersion: "book-optimization/1.0",
              batchId: "race-double-resume",
              phase: "running",
              policy: basePolicy,
              startedAt: "2026-12-11T05:00:00.000Z",
              updatedAt: "2026-12-11T05:02:00.000Z",
              queue: [1, 2],
              perChapter: {
                1: { status: "passed", attempts: 1, retriesUsed: 0 },
                2: { status: "running", attempts: 1, retriesUsed: 0 },
              },
            })
            return { loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }
          },
          evaluateChapter: evalSpy,
        },
      }),
    ).rejects.toThrow("整书优化已有运行中的并发批次")
    const afterDoubleResume = await loadBookOptimizationState(PROJECT)
    expect(afterDoubleResume?.batchId).toBe("race-double-resume")
    expect(afterDoubleResume?.phase).toBe("running")
    expect(afterDoubleResume?.perChapter[2]?.status).toBe("running")
    expect(evalSpy).not.toHaveBeenCalled()

    // 场景 5b：崩溃恢复路径（锁前磁盘已为 phase="running"）仍正常恢复并完成剩余章节
    const crashEvalSpy = vi.fn(async () => ({ snapshot: makeSnapshot({ overallPassed: true }) }))
    const crashResumed = await runBookOptimization(PROJECT, {
      policy: basePolicy,
      llmConfig: LLM,
      preflight: makePreflight([1, 2]),
      deps: {
        findChapterFileByNumber: async (_pp, n) => (n === 1 ? ch1Path : ch2Path),
        loadBookRulesReadOnly: async () => ({ loaded: false, rules: { version: "1.0", prohibitions: [], allowedDeviations: [] } }),
        evaluateChapter: crashEvalSpy,
      },
    })
    expect(crashResumed.batchId).toBe("race-double-resume")
    expect(crashResumed.phase).toBe("completed")
    expect(crashEvalSpy).toHaveBeenCalledTimes(1)
  })
})
