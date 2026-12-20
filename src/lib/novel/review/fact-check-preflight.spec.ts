import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ContextPack } from "../context/context-engine"
import type { DeepChapterGenerationDeps } from "../chapter/deep-chapter-generation"
import { buildDecisionGates, collectBlockingIssues } from "../chapter/deep-chapter-decision-gates"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import type { FactCheckResult } from "../memory/fact-snapshot"
import type { NumericFactFinding } from "../canon/numeric-fact-checker"

const fsReadFileMock = vi.hoisted(() => vi.fn<(path: string) => Promise<string>>(async () => {
  const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
  err.code = "ENOENT"
  throw err
}))
const fsListMock = vi.hoisted(() => vi.fn<() => Promise<unknown[]>>(async () => []))

vi.mock("@/commands/fs", async () => {
  const actual = await vi.importActual<typeof import("@/commands/fs")>("@/commands/fs")
  return {
    ...actual,
    readFile: fsReadFileMock,
    listDirectory: fsListMock,
  }
})

import {
  loadProjectChaptersForFactCheck,
  numericFindingsToReviewResults,
  runFactCheckMechanicalPreflight,
  snapshotFactCheckToReviewResults,
} from "./fact-check-preflight"
import { runFullReviewWithSixDim } from "../chapter/deep-chapter-review"
import { reviewChapter } from "./review-adapter"

describe("fact-check-preflight 映射与共享读盘", () => {
  beforeEach(() => {
    fsReadFileMock.mockReset()
    fsReadFileMock.mockImplementation(async () => {
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })
    fsListMock.mockReset()
    fsListMock.mockResolvedValue([])
  })

  it("numericFindingsToReviewResults 将序数回退升为 P0 error、基数飘移保留 warning，并按 targetChapter 过滤", () => {
    const raw: NumericFactFinding[] = [
      {
        type: "numeric_drift",
        subtype: "consistency_mechanical",
        severity: "warning",
        ref: "numeric:他",
        message: "他的层从第 1 章 (五) 回退到第 2 章 (三)，序数类只允许递增。",
        chapter: 2,
        evidence: "subject=他; ch1=五; ch2=三",
        verdict: "candidate_conflict",
      },
      {
        type: "numeric_drift",
        subtype: "consistency_mechanical",
        severity: "warning",
        ref: "numeric:他",
        message: "他的数量 (把) 跨章不一致: 第1章 3把 / 第2章 5把。",
        chapter: 2,
        evidence: "subject=他; kind=count; unit=把; values=3,5",
        verdict: "candidate_conflict",
      },
      {
        type: "numeric_drift",
        subtype: "consistency_mechanical",
        severity: "warning",
        ref: "numeric:旧章",
        message: "旧章历史回退，序数类只允许递增。",
        chapter: 1,
        evidence: "old",
        verdict: "candidate_conflict",
      },
    ]

    const mapped = numericFindingsToReviewResults(raw, 2)
    expect(mapped).toHaveLength(2)
    expect(mapped[0]!.severity).toBe("error")
    expect(mapped[0]!.type).toBe("consistency_mechanical")
    expect(mapped[0]!.continuityMeta?.subtype).toBe("fact_check_ordinal_regression")
    expect(mapped[1]!.severity).toBe("warning")
    expect(mapped[1]!.continuityMeta?.subtype).toBe("fact_check_numeric_drift")
  })

  it("snapshotFactCheckToReviewResults 将 blocking 映射为 P0 error 并过滤无关章节", () => {
    const results: FactCheckResult[] = [
      {
        severity: "blocking",
        type: "location_conflict",
        message: "角色同时间出现在两个相距千里地点",
        evidenceA: "第1章：北境雪原",
        evidenceB: "第2章：南海孤岛",
        chapters: [1, 2],
        confidence: 0.95,
        suggestion: "补充跨州传送或修正时间间隔",
      },
      {
        severity: "blocking",
        type: "timeline_conflict",
        message: "前两章历史冲突",
        evidenceA: "a",
        evidenceB: "b",
        chapters: [0, 1],
        confidence: 0.9,
        suggestion: "fix",
      },
    ]

    const mapped = snapshotFactCheckToReviewResults(results, 2)
    expect(mapped).toHaveLength(1)
    expect(mapped[0]!.severity).toBe("error")
    expect(mapped[0]!.type).toBe("consistency_mechanical")
    expect(mapped[0]!.continuityMeta?.subtype).toBe("fact_check_location_conflict")
  })

  it("空目录 / ENOENT 静默降级为 [] 不阻断审稿", async () => {
    const chapters = await loadProjectChaptersForFactCheck("/mock/project")
    expect(chapters).toEqual([])

    const preflight = await runFactCheckMechanicalPreflight("/mock/project", 1, {
      chapterText: "主角林砚练气三层推开门。",
    })
    expect(preflight.reviewResults).toEqual([])
    expect(preflight.blockingCount).toBe(0)
  })
})

describe("P0 前置事实核查拦截语义审稿与返修闭环", () => {
  beforeEach(() => {
    fsReadFileMock.mockReset()
    fsReadFileMock.mockImplementation(async () => {
      const err: NodeJS.ErrnoException = new Error("ENOENT: no such file or directory")
      err.code = "ENOENT"
      throw err
    })
    fsListMock.mockReset()
    fsListMock.mockResolvedValue([])
  })

  it("runFullReviewWithSixDim 在检测到第 2 章序数回退 P0 时，前置短路 reviewChapter 与 6-dim 并触发 consistency failed 门控", async () => {
    fsListMock.mockImplementation(async (dir?: string) => {
      if (String(dir).endsWith("/wiki/chapters")) {
        return [{ name: "chapter-001.md", path: "/proj/wiki/chapters/chapter-001.md", is_dir: false }]
      }
      return []
    })
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("chapter-001.md")) {
        return "---\nchapter_number: 1\n---\n他已经突破到练气五层。"
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })

    const reviewChapterMock = vi.fn(async () => [])
    const runSixDimMock = vi.fn(async () => ({}))
    const thinking: string[] = []
    const deps = {
      buildContextPack: vi.fn(),
      contextPackToPrompt: vi.fn(),
      reviewChapter: reviewChapterMock,
      runSixDimensionReview: runSixDimMock,
      streamChat: vi.fn(),
    } as unknown as DeepChapterGenerationDeps

    const reviewOut = await runFullReviewWithSixDim(
      "次日清晨，他仍是练气三层修为，迎面走入演武场。",
      2,
      "/proj",
      deps,
      undefined,
      { task: "审稿第2章" } as unknown as ContextPack,
      { onThinking: (t) => thinking.push(t) },
    )

    expect(reviewChapterMock).not.toHaveBeenCalled()
    expect(runSixDimMock).not.toHaveBeenCalled()
    expect(reviewOut.semanticReviewCompleted).toBe(false)
    expect(reviewOut.reviewResults.some((r) => r.severity === "error" && r.type === "consistency_mechanical")).toBe(true)
    expect(thinking.join("\n")).toContain("前置事实核查拦截")

    const gates = buildDecisionGates(
      reviewOut.reviewResults,
      0,
      undefined,
      undefined,
      reviewOut.semanticReviewCompleted,
    )
    expect(gates.consistency.status).toBe("failed")
    expect(gates.overall).toBe("fail")
    expect(collectBlockingIssues(gates).length).toBeGreaterThan(0)
  })

  it("runFactCheckMechanicalPreflight 对比历史快照与 draftSnapshot 命中 blocking 状态跳变时短路 reviewChapter LLM", async () => {
    const baseSnap: ChapterSnapshot = {
      chapterId: "chapter-1",
      chapterNumber: 1,
      summary: "第1章摘要",
      characters: ["林砚"],
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: ["林砚：健康"],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [],
      timelineEvents: [],
      conflicts: [],
      endingHook: "雨夜尾声",
      graphNodes: [],
      graphEdges: [],
    }
    const ch2DraftSnap: ChapterSnapshot = {
      ...baseSnap,
      chapterId: "chapter-2",
      chapterNumber: 2,
      characterStateChanges: ["林砚：重伤"],
    }
    fsListMock.mockImplementation(async (dir?: string) => {
      if (String(dir).endsWith("/.novel/snapshots")) {
        return [{ name: "001.snapshot.json", path: "/proj/.novel/snapshots/001.snapshot.json", is_dir: false }]
      }
      return []
    })
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/001.snapshot.json") || path === "/proj/.novel/snapshots/001.snapshot.json") {
        return JSON.stringify(baseSnap)
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })

    const preflight = await runFactCheckMechanicalPreflight("/proj", 2, {
      chapterText: "第2章正文草稿",
      draftSnapshot: ch2DraftSnap,
    })
    expect(preflight.blockingCount).toBeGreaterThan(0)
    expect(preflight.reviewResults[0]!.severity).toBe("error")

    let semanticCompleted = false
    const reviewResults = await reviewChapter("/proj", "第2章正文草稿", 2, {
      novelMode: true,
      characterNames: [],
      injectedContinuityResults: [],
      injectedBookRulesResults: [],
      injectedWorldConstraintResults: [],
      injectedFactCheckResults: preflight.reviewResults,
      onSemanticReviewCompleted: () => { semanticCompleted = true },
    })
    expect(semanticCompleted).toBe(false)
    expect(reviewResults.some((r) => r.severity === "error" && r.continuityMeta?.subtype === "fact_check_character_jump")).toBe(true)
  })

  it("outline-001.snapshot.json（chapterNumber=-1）存在时绝不与第 1 章草稿跨源比对造成误杀", async () => {
    const outlineSnap: ChapterSnapshot = {
      chapterId: "outline-1",
      chapterNumber: -1,
      summary: "全书大纲快照",
      characters: ["林砚"],
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: ["林砚：健康"],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
    }
    const ch1DraftSnap: ChapterSnapshot = {
      ...outlineSnap,
      chapterId: "chapter-1",
      chapterNumber: 1,
      characterStateChanges: ["林砚：重伤"],
    }
    fsListMock.mockImplementation(async (dir?: string) => {
      if (String(dir).endsWith("/.novel/snapshots")) {
        return [{ name: "outline-001.snapshot.json", path: "/proj/.novel/snapshots/outline-001.snapshot.json", is_dir: false }]
      }
      return []
    })
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/outline-001.snapshot.json") || path === "/proj/.novel/snapshots/outline-001.snapshot.json") {
        return JSON.stringify(outlineSnap)
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })

    const preflight = await runFactCheckMechanicalPreflight("/proj", 1, {
      chapterText: "第1章开篇林砚便身负重伤躲入雨巷。",
      draftSnapshot: ch1DraftSnap,
    })
    expect(preflight.checkedSnapshotCount).toBe(0)
    expect(preflight.blockingCount).toBe(0)
    expect(preflight.reviewResults).toEqual([])
  })

  it("Wave P0: runFactCheckMechanicalPreflight 读取 world-blueprint.powerSystems 消除炼气九层→筑基一层误报并在蓝图损坏时 fail-closed", async () => {
    const validBp = JSON.stringify({
      version: "1.0",
      worldType: "玄幻",
      layers: {},
      crossRefs: [],
      powerSystems: [
        {
          id: "ps-1",
          name: "修仙",
          direction: "ascending",
          ranks: [
            { id: "r1", name: "炼气", order: 1, subLevels: 9 },
            { id: "r2", name: "筑基", order: 2, subLevels: 3 },
          ],
        },
      ],
    })
    fsListMock.mockImplementation(async (dir?: string) => {
      if (String(dir).endsWith("/wiki/chapters")) {
        return [{ name: "chapter-1.md", path: "/proj/wiki/chapters/chapter-1.md", is_dir: false }]
      }
      return []
    })
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/.novel/world-blueprint.json")) return validBp
      if (path.endsWith("/chapter-1.md")) return "林渊已是炼气九层巅峰。"
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })

    const okRes = await runFactCheckMechanicalPreflight("/proj", 2, {
      chapterText: "林渊突破至筑基一层。",
      knownSubjects: ["林渊"],
    })
    expect(okRes.blockingCount).toBe(0)

    // 损坏蓝图 JSON → fail-closed 产出 P0 error（有历史章触发数值核查链路）
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/.novel/world-blueprint.json")) return "{corrupt"
      if (path.endsWith("/chapter-1.md")) return "林渊已是炼气九层巅峰。"
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })
    const corruptRes = await runFactCheckMechanicalPreflight("/proj", 2, {
      chapterText: "林渊推门而出。",
      knownSubjects: ["林渊"],
    })
    expect(corruptRes.blockingCount).toBeGreaterThan(0)
    expect(corruptRes.reviewResults.some((r) => r.severity === "error" && r.evidence === "fact_check_preflight_failed:numeric")).toBe(true)

    // Review fix HIGH-01: 首章（无历史章）同样加载蓝图：命中越阶禁词产出 fact_check_power_forbid_ability；首章蓝图损坏同样 fail-closed
    const bpWithForbid = JSON.stringify({
      version: "1.0",
      worldType: "玄幻",
      layers: {},
      crossRefs: [],
      powerSystems: [
        {
          id: "ps-1",
          name: "修仙",
          direction: "ascending",
          ranks: [
            { id: "r1", name: "炼气", order: 1, subLevels: 9, forbidAbilityTerms: ["御剑飞行"] },
            { id: "r2", name: "筑基", order: 2 },
          ],
        },
      ],
    })
    fsListMock.mockResolvedValue([])
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/.novel/world-blueprint.json")) return bpWithForbid
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })
    const ch1Forbid = await runFactCheckMechanicalPreflight("/proj", 1, {
      chapterText: "林渊不过炼气三层，却直接御剑飞行。",
      knownSubjects: ["林渊"],
    })
    expect(
      ch1Forbid.reviewResults.some(
        (r) =>
          r.continuityMeta?.subtype === "fact_check_power_forbid_ability" &&
          r.relatedMemory === ".novel/world-blueprint.json" &&
          r.message.includes("御剑飞行"),
      ),
    ).toBe(true)

    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/.novel/world-blueprint.json")) return "{corrupt"
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })
    const ch1Corrupt = await runFactCheckMechanicalPreflight("/proj", 1, {
      chapterText: "林渊推门而出。",
      knownSubjects: ["林渊"],
    })
    expect(ch1Corrupt.blockingCount).toBeGreaterThan(0)
    expect(ch1Corrupt.reviewResults.some((r) => r.evidence === "fact_check_preflight_failed:numeric")).toBe(true)
  })

  it("D2.4: 重写前序章节导致后续章节序数回退时，前置核查仍拦截并产出 P0 error", async () => {
    fsListMock.mockImplementation(async (dir?: string) => {
      if (String(dir).endsWith("/wiki/chapters")) {
        return [{ name: "chapter-002.md", path: "/proj/wiki/chapters/chapter-002.md", is_dir: false }]
      }
      return []
    })
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("chapter-002.md")) {
        return "---\nchapter_number: 2\n---\n他此刻仍是炼气三层。"
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })

    const res = await runFactCheckMechanicalPreflight("/proj", 1, {
      chapterText: "他已经突破到炼气九层。",
    })
    expect(res.blockingCount).toBeGreaterThan(0)
    expect(res.reviewResults.some((r) => r.severity === "error" && r.continuityMeta?.subtype === "fact_check_ordinal_regression")).toBe(true)
  })

  it("D2.4: 重写前序章节时快照规则核查同样纳入后序章节快照（> targetSnapNum）", async () => {
    const ch3Snap: ChapterSnapshot = {
      chapterId: "chapter-3",
      chapterNumber: 3,
      summary: "林渊重返宗门",
      characters: ["林渊"],
      locations: ["宗门"],
      organizations: [],
      items: [],
      events: ["林渊回到宗门"],
      characterStateChanges: ["林渊：健康"],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
    }
    const ch1DraftSnap: ChapterSnapshot = {
      ...ch3Snap,
      chapterId: "chapter-1",
      chapterNumber: 1,
      summary: "林渊重伤坠崖",
      characterStateChanges: ["林渊：重伤"],
    }
    fsListMock.mockImplementation(async (dir?: string) => {
      if (String(dir).endsWith("/.novel/snapshots")) {
        return [{ name: "003.snapshot.json", path: "/proj/.novel/snapshots/003.snapshot.json", is_dir: false }]
      }
      return []
    })
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/003.snapshot.json") || path === "/proj/.novel/snapshots/003.snapshot.json") {
        return JSON.stringify(ch3Snap)
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })

    const res = await runFactCheckMechanicalPreflight("/proj", 1, {
      chapterText: "第1章林渊重伤坠崖。",
      draftSnapshot: ch1DraftSnap,
    })
    expect(res.checkedSnapshotCount).toBe(2)
  })

  it("D2.4: wiki/chapters 目录或章节文件遭遇非 ENOENT I/O 错误时 fail-closed 产出 P0 error", async () => {
    // 1) listDirectory 遭遇 EIO
    fsListMock.mockImplementation(async (dir?: string) => {
      if (String(dir).endsWith("/wiki/chapters")) {
        const err: NodeJS.ErrnoException = new Error("EIO: disk read failed")
        err.code = "EIO"
        throw err
      }
      return []
    })
    const dirErr = await runFactCheckMechanicalPreflight("/proj", 2, {
      chapterText: "第2章正文。",
      knownSubjects: ["林渊"],
    })
    expect(dirErr.blockingCount).toBeGreaterThan(0)
    expect(dirErr.reviewResults.some((r) => r.severity === "error" && r.evidence === "fact_check_preflight_failed:numeric")).toBe(true)

    // 2) readFile 读某章遭遇 EACCES
    fsListMock.mockImplementation(async (dir?: string) => {
      if (String(dir).endsWith("/wiki/chapters")) {
        return [{ name: "chapter-001.md", path: "/proj/wiki/chapters/chapter-001.md", is_dir: false }]
      }
      return []
    })
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("chapter-001.md")) {
        const err: NodeJS.ErrnoException = new Error("EACCES: permission denied")
        err.code = "EACCES"
        throw err
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })
    const fileErr = await runFactCheckMechanicalPreflight("/proj", 2, {
      chapterText: "第2章正文。",
      knownSubjects: ["林渊"],
    })
    expect(fileErr.blockingCount).toBeGreaterThan(0)
    expect(fileErr.reviewResults.some((r) => r.severity === "error" && r.evidence === "fact_check_preflight_failed:numeric")).toBe(true)
  })

  it("D2.4: character-states.json 损坏且未显式传入 knownSubjects 时 fail-closed 产出 P0 error", async () => {
    fsListMock.mockImplementation(async (dir?: string) => {
      if (String(dir).endsWith("/wiki/chapters")) {
        return [{ name: "chapter-001.md", path: "/proj/wiki/chapters/chapter-001.md", is_dir: false }]
      }
      return []
    })
    fsReadFileMock.mockImplementation(async (path: string) => {
      if (path.endsWith("chapter-001.md")) return "---\nchapter_number: 1\n---\n林渊已是练气三层。"
      if (path.endsWith("/.novel/character-states.json")) {
        return "{corrupt-character-states"
      }
      const err: NodeJS.ErrnoException = new Error("ENOENT")
      err.code = "ENOENT"
      throw err
    })
    const res = await runFactCheckMechanicalPreflight("/proj", 2, {
      chapterText: "林渊踏出石室。",
    })
    expect(res.blockingCount).toBeGreaterThan(0)
    expect(res.reviewResults.some((r) => r.severity === "error" && r.evidence === "fact_check_preflight_failed:numeric")).toBe(true)
  })
})
