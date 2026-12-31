// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

const fsMocks = vi.hoisted(() => ({
  createDirectory: vi.fn(async (_path: string) => undefined),
  readFile: vi.fn(async (_path: string): Promise<string> => {
    throw new Error("ENOENT: no such file or directory")
  }),
  writeFileAtomic: vi.fn(async (_path: string, _content: string) => undefined),
}))

vi.mock("@/commands/fs", () => ({
  createDirectory: fsMocks.createDirectory,
  readFile: fsMocks.readFile,
  writeFileAtomic: fsMocks.writeFileAtomic,
}))

import {
  REVIEW_LEDGER_FILE,
  appendReviewLedgerEntry,
  buildLatestReviewPointer,
  buildReviewLedgerHeatmap,
  evaluateHeterogeneousModelGate,
  loadReviewLedger,
  normalizeModelFamily,
  normalizeModelIdentity,
  reviewLedgerFilePath,
  type ReviewLedgerEntry,
  type ReviewLedgerStorageDeps,
} from "./review-ledger"

const VALID_SHA_A = "a".repeat(64)
const VALID_SHA_B = "b".repeat(64)
const VALID_SHA_C = "c".repeat(64)

function createMemoryDeps(initialFiles: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initialFiles))
  const lockCalls: string[] = []
  const createdDirs: string[] = []
  const deps: ReviewLedgerStorageDeps = {
    readFile: async (path: string) => {
      const hit = files.get(path)
      if (hit === undefined) throw new Error(`ENOENT: no such file or directory: ${path}`)
      return hit
    },
    writeFileAtomic: async (path: string, content: string) => {
      files.set(path, content)
    },
    createDirectory: async (path: string) => {
      createdDirs.push(path)
    },
    withProjectLock: async <T>(key: string, fn: () => Promise<T>) => {
      lockCalls.push(key)
      return fn()
    },
  }
  return { files, lockCalls, createdDirs, deps }
}

function makeEntry(overrides: Partial<ReviewLedgerEntry> = {}): ReviewLedgerEntry {
  return {
    entryId: "rl-1",
    chapterNumber: 1,
    draftId: "draft-ch1-v1",
    bodySha256: VALID_SHA_A,
    writerModel: "claude-sonnet-4-5",
    writerModelFamily: "claude",
    reviewerModel: "gemini-2.5-pro",
    reviewerModelFamily: "gemini",
    reviewCaliber: "cold_blind_hetero",
    dimensions: {
      plot: 9.2,
      character: 9.0,
      pacing: 8.8,
    },
    overallScore: 9.0,
    minDimScore: 8.8,
    p0Count: 0,
    p1Count: 1,
    verdict: "pass",
    recordedAt: "2026-12-30T10:00:00.000Z",
    ...overrides,
  }
}

describe("review-ledger (#213 写审异构硬闸、持久化账本与跨口径热力图)", () => {
  beforeEach(() => {
    fsMocks.createDirectory.mockReset()
    fsMocks.createDirectory.mockResolvedValue(undefined)
    fsMocks.readFile.mockReset()
    fsMocks.readFile.mockRejectedValue(new Error("ENOENT: no such file or directory"))
    fsMocks.writeFileAtomic.mockReset()
    fsMocks.writeFileAtomic.mockResolvedValue(undefined)
  })

  describe("normalizeModelFamily & normalizeModelIdentity", () => {
    it("准确归一化 claude / gemini / gpt / deepseek / qwen 全家族别名", () => {
      // claude
      expect(normalizeModelFamily("claude-sonnet-4-5")).toBe("claude")
      expect(normalizeModelFamily("anthropic/claude-3.7-sonnet")).toBe("claude")
      expect(normalizeModelFamily("Claude3.5-Haiku")).toBe("claude")
      expect(normalizeModelFamily("OPUS-4.1")).toBe("claude")
      expect(normalizeModelFamily("sonnet4")).toBe("claude")

      // gemini
      expect(normalizeModelFamily("gemini-2.5-pro")).toBe("gemini")
      expect(normalizeModelFamily("google/gemini-2.5-flash")).toBe("gemini")
      expect(normalizeModelFamily("Gemini Neon (High)")).toBe("gemini")
      expect(normalizeModelFamily("carbon-medium")).toBe("gemini")
      expect(normalizeModelFamily("helium-xhigh")).toBe("gemini")
      expect(normalizeModelFamily("hydrogen-low")).toBe("gemini")
      expect(normalizeModelFamily("flash_lite")).toBe("gemini")
      expect(normalizeModelFamily("pro")).toBe("gemini")

      // gpt（含 o1/o3/o4 及 o3-pro 防止被 pro 误判）
      expect(normalizeModelFamily("gpt-4o")).toBe("gpt")
      expect(normalizeModelFamily("gpt5-turbo")).toBe("gpt")
      expect(normalizeModelFamily("openai/o3-mini")).toBe("gpt")
      expect(normalizeModelFamily("o3-pro")).toBe("gpt")
      expect(normalizeModelFamily("o1-preview")).toBe("gpt")
      expect(normalizeModelFamily("o4-mini")).toBe("gpt")
      expect(normalizeModelFamily("ChatGPT-4o")).toBe("gpt")

      // deepseek
      expect(normalizeModelFamily("deepseek-reasoner")).toBe("deepseek")
      expect(normalizeModelFamily("DeepSeek-V3-Pro")).toBe("deepseek")
      expect(normalizeModelFamily("deepseek3")).toBe("deepseek")

      // qwen
      expect(normalizeModelFamily("qwen-max")).toBe("qwen")
      expect(normalizeModelFamily("qwen2.5-72b-instruct")).toBe("qwen")
      expect(normalizeModelFamily("tongyi-qwen-plus")).toBe("qwen")
      expect(normalizeModelFamily("dashscope/model-pro")).toBe("qwen")
    })

    it("未知模型、边界干扰词与空入参归一为 unknown 并保留标准化小写入参供审计", () => {
      expect(normalizeModelFamily(undefined)).toBe("unknown")
      expect(normalizeModelFamily(null)).toBe("unknown")
      expect(normalizeModelFamily("   ")).toBe("unknown")
      expect(normalizeModelFamily("---")).toBe("unknown")
      expect(normalizeModelFamily("llama-3.3-70b")).toBe("unknown")
      expect(normalizeModelFamily("hero1-product-v2")).toBe("unknown")

      const identity = normalizeModelIdentity("  Meta/Llama-3.3   70B  ")
      expect(identity).toEqual({
        raw: "  Meta/Llama-3.3   70B  ",
        normalized: "meta/llama-3.3 70b",
        family: "unknown",
      })
      expect(normalizeModelIdentity(null)).toEqual({
        raw: "",
        normalized: "",
        family: "unknown",
      })
    })
  })

  describe("evaluateHeterogeneousModelGate", () => {
    it("requireHeterogeneousModel=true 且为不同已知家族时放行", () => {
      const res = evaluateHeterogeneousModelGate({
        writerModel: "Claude-Sonnet-4.5",
        reviewerModel: "Gemini-2.5-Pro",
        reviewCaliber: "cold_blind_hetero",
        requireHeterogeneousModel: true,
      })
      expect(res.ok).toBe(true)
      expect(res.code).toBe("HETERO_MODEL_VERIFIED")
      expect(res.enforced).toBe(true)
      expect(res.reviewCaliber).toBe("cold_blind_hetero")
      expect(res.writerModel).toBe("claude-sonnet-4.5")
      expect(res.writerModelFamily).toBe("claude")
      expect(res.reviewerModel).toBe("gemini-2.5-pro")
      expect(res.reviewerModelFamily).toBe("gemini")
    })

    it("requireHeterogeneousModel=true 且同家族自写自审时返回 SAME_MODEL_FAMILY_SELF_REVIEW", () => {
      const res = evaluateHeterogeneousModelGate({
        writerModel: "anthropic/claude-opus-4",
        reviewerModel: "claude-3.7-sonnet",
        reviewCaliber: "cold_blind_hetero",
        requireHeterogeneousModel: true,
      })
      expect(res.ok).toBe(false)
      expect(res.code).toBe("SAME_MODEL_FAMILY_SELF_REVIEW")
      expect(res.writerModelFamily).toBe("claude")
      expect(res.reviewerModelFamily).toBe("claude")
      expect(res.reason).toContain("claude")
    })

    it("requireHeterogeneousModel=true 且缺失任一模型标识时返回 MISSING_MODEL_IDENTITY_FOR_HETERO_REVIEW", () => {
      const missingBoth = evaluateHeterogeneousModelGate({
        requireHeterogeneousModel: true,
      })
      expect(missingBoth.ok).toBe(false)
      expect(missingBoth.code).toBe("MISSING_MODEL_IDENTITY_FOR_HETERO_REVIEW")
      expect(missingBoth.reason).toContain("writerModel")
      expect(missingBoth.reason).toContain("reviewerModel")

      const missingReviewer = evaluateHeterogeneousModelGate({
        writerModel: "gpt-4o",
        reviewerModel: "  ",
        requireHeterogeneousModel: true,
      })
      expect(missingReviewer.ok).toBe(false)
      expect(missingReviewer.code).toBe("MISSING_MODEL_IDENTITY_FOR_HETERO_REVIEW")
      expect(missingReviewer.reason).toContain("reviewerModel")
    })

    it("requireHeterogeneousModel=true 且任一模型为 unknown 时阻断并保留标准化名称", () => {
      const unknownBoth = evaluateHeterogeneousModelGate({
        writerModel: "Custom-Alpha-1",
        reviewerModel: "Custom-Beta-2",
        requireHeterogeneousModel: true,
      })
      expect(unknownBoth.ok).toBe(false)
      expect(unknownBoth.code).toBe("UNKNOWN_MODEL_FAMILY_FOR_HETERO_REVIEW")
      expect(unknownBoth.writerModel).toBe("custom-alpha-1")
      expect(unknownBoth.reviewerModel).toBe("custom-beta-2")
      expect(unknownBoth.reason).toContain("custom-alpha-1")
      expect(unknownBoth.reason).toContain("custom-beta-2")

      const unknownReviewer = evaluateHeterogeneousModelGate({
        writerModel: "deepseek-r1",
        reviewerModel: "mistral-large",
        requireHeterogeneousModel: true,
      })
      expect(unknownReviewer.ok).toBe(false)
      expect(unknownReviewer.code).toBe("UNKNOWN_MODEL_FAMILY_FOR_HETERO_REVIEW")
      expect(unknownReviewer.writerModelFamily).toBe("deepseek")
      expect(unknownReviewer.reviewerModelFamily).toBe("unknown")
    })

    it("未开启 requireHeterogeneousModel 时放行但仍如实返回归一化家族", () => {
      const res = evaluateHeterogeneousModelGate({
        writerModel: "claude-sonnet-4",
        reviewerModel: "claude-haiku-4",
        reviewCaliber: "self_check",
      })
      expect(res.ok).toBe(true)
      expect(res.code).toBe("HETERO_CHECK_SKIPPED")
      expect(res.enforced).toBe(false)
      expect(res.writerModelFamily).toBe("claude")
      expect(res.reviewerModelFamily).toBe("claude")
    })
  })

  describe("持久化单写者追加账本 loadReviewLedger / appendReviewLedgerEntry / buildLatestReviewPointer", () => {
    it("reviewLedgerFilePath 规范化路径并校验空 projectPath", () => {
      expect(reviewLedgerFilePath("C:\\books\\demo\\")).toBe(`C:/books/demo/${REVIEW_LEDGER_FILE}`)
      expect(() => reviewLedgerFilePath("   ")).toThrow(/Invalid projectPath/)
    })

    it("文件不存在时 loadReviewLedger 降级返回空账本（支持默认 fs 与 DI）", async () => {
      const emptyDefault = await loadReviewLedger("/proj/book-default")
      expect(emptyDefault).toEqual({ schemaVersion: 1, entries: [], updatedAt: "" })

      const { deps, lockCalls } = createMemoryDeps()
      const emptyDi = await loadReviewLedger("/proj/book-di", deps)
      expect(emptyDi).toEqual({ schemaVersion: 1, entries: [], updatedAt: "" })
      expect(lockCalls).toEqual(["review-ledger:/proj/book-di"])
    })

    it("单写者原子追加多条记录、自动推算分数、保留 campaignId 并生成瘦身指针", async () => {
      const { files, lockCalls, createdDirs, deps } = createMemoryDeps()

      const first = await appendReviewLedgerEntry(
        "/proj/book",
        {
          chapterNumber: 3,
          draftId: "draft-ch3-r1",
          bodySha256: VALID_SHA_A.toUpperCase(),
          writerModel: "Claude-Sonnet-4-5",
          reviewerModel: "DeepSeek-R1",
          reviewCaliber: "cold_blind_hetero",
          dimensions: { plot: 9.2, character: 8.6, pacing: 9.2 },
          p0Count: 0,
          p1Count: 1,
          verdict: "pass",
          campaignId: "remake-2026-q4",
          nowMs: 1_767_000_000_000,
          requireHeterogeneousModel: true,
        },
        deps,
      )

      expect(first.totalEntries).toBe(1)
      expect(first.entry.bodySha256).toBe(VALID_SHA_A)
      expect(first.entry.writerModelFamily).toBe("claude")
      expect(first.entry.reviewerModelFamily).toBe("deepseek")
      expect(first.entry.overallScore).toBe(9)
      expect(first.entry.minDimScore).toBe(8.6)
      expect(first.entry.campaignId).toBe("remake-2026-q4")
      expect(createdDirs).toEqual(["/proj/book/.novel"])
      expect(lockCalls).toEqual(["review-ledger:/proj/book"])

      // buildLatestReviewPointer 瘦身指针不携带全量 dimensions
      const pointer = buildLatestReviewPointer(first.entry)
      expect(pointer).toEqual(first.latestPointer)
      expect(pointer.ledgerFile).toBe(REVIEW_LEDGER_FILE)
      expect(pointer.entryId).toBe(first.entry.entryId)
      expect(pointer.campaignId).toBe("remake-2026-q4")
      expect("dimensions" in pointer).toBe(false)

      // 第二次追加显式 entryId / overallScore / minDimScore / recordedAt（无 dimensions）
      const second = await appendReviewLedgerEntry(
        "/proj/book",
        {
          entryId: "custom-entry-2",
          chapterNumber: 3,
          draftId: "draft-ch3-r2",
          bodySha256: VALID_SHA_B,
          writerModel: "claude-sonnet-4-5",
          reviewerModel: "gemini-2.5-pro",
          reviewCaliber: "chief_editor",
          overallScore: 9.456,
          p0Count: 0,
          p1Count: 0,
          verdict: "pass",
          recordedAt: "2026-12-31T08:00:00.000Z",
          nowMs: 1_767_000_001_000,
        },
        deps,
      )

      expect(second.totalEntries).toBe(2)
      expect(second.entry.entryId).toBe("custom-entry-2")
      expect(second.entry.overallScore).toBe(9.46)
      expect(second.entry.minDimScore).toBe(9.46)
      expect(second.latestPointer.campaignId).toBeUndefined()

      // 回读验证落盘 JSON 完整保留两条记录
      const loaded = await loadReviewLedger("/proj/book", deps)
      expect(loaded.schemaVersion).toBe(1)
      expect(loaded.entries).toHaveLength(2)
      expect(loaded.entries[0].entryId).toBe(first.entry.entryId)
      expect(loaded.entries[1].entryId).toBe("custom-entry-2")
      expect(files.get("/proj/book/.novel/review-ledger.json")).toContain("custom-entry-2")
    })

    it("默认 fs 路径下 appendReviewLedgerEntry 调用 createDirectory 与 writeFileAtomic", async () => {
      const result = await appendReviewLedgerEntry("/proj/default-write", {
        chapterNumber: 1,
        draftId: "draft-1",
        bodySha256: VALID_SHA_A,
        writerModel: "gpt-4o",
        reviewerModel: "claude-opus-4",
        reviewCaliber: "cold_blind_hetero",
        overallScore: 9.1,
        minDimScore: 8.9,
        p0Count: 0,
        p1Count: 0,
        verdict: "pass",
        requireHeterogeneousModel: true,
      })

      expect(result.totalEntries).toBe(1)
      expect(fsMocks.createDirectory).toHaveBeenCalledWith("/proj/default-write/.novel")
      expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    })

    it("异构硬闸不通过或重复 entryId 或字段非法时拒绝写入且不落盘", async () => {
      const { files, deps } = createMemoryDeps()

      await expect(
        appendReviewLedgerEntry(
          "/proj/book",
          {
            chapterNumber: 1,
            draftId: "draft-1",
            bodySha256: VALID_SHA_A,
            writerModel: "gemini-2.5-pro",
            reviewerModel: "gemini-2.5-flash",
            reviewCaliber: "cold_blind_hetero",
            overallScore: 9.5,
            p0Count: 0,
            p1Count: 0,
            verdict: "pass",
            requireHeterogeneousModel: true,
          },
          deps,
        ),
      ).rejects.toThrow(/SAME_MODEL_FAMILY_SELF_REVIEW/)
      expect(files.size).toBe(0)

      // 缺少 overallScore 且 dimensions 为空
      await expect(
        appendReviewLedgerEntry(
          "/proj/book",
          {
            chapterNumber: 1,
            draftId: "draft-1",
            bodySha256: VALID_SHA_A,
            reviewCaliber: "self_check",
            p0Count: 0,
            p1Count: 0,
            verdict: "pass",
          },
          deps,
        ),
      ).rejects.toThrow(/Invalid overallScore/)

      // 写入一条带固定 entryId 的记录，再重复写入同 entryId 应报错
      await appendReviewLedgerEntry(
        "/proj/book",
        {
          entryId: "dup-id",
          chapterNumber: 1,
          draftId: "draft-1",
          bodySha256: VALID_SHA_A,
          reviewCaliber: "self_check",
          overallScore: 8.5,
          p0Count: 0,
          p1Count: 0,
          verdict: "revise",
          campaignId: "   ",
        },
        deps,
      )
      await expect(
        appendReviewLedgerEntry(
          "/proj/book",
          {
            entryId: "dup-id",
            chapterNumber: 1,
            draftId: "draft-2",
            bodySha256: VALID_SHA_B,
            reviewCaliber: "self_check",
            overallScore: 9.0,
            p0Count: 0,
            p1Count: 0,
            verdict: "pass",
          },
          deps,
        ),
      ).rejects.toThrow(/DUPLICATE_LEDGER_ENTRY_ID/)
    })

    it("入参校验覆盖非法章号 / sha256 / caliber / 分数 / 计数 / 控制字符 / nowMs / dimensions", async () => {
      const { deps } = createMemoryDeps()
      const base: {
        chapterNumber: number
        draftId: string
        bodySha256: string
        reviewCaliber: "self_check"
        overallScore: number
        p0Count: number
        p1Count: number
        verdict: string
      } = {
        chapterNumber: 1,
        draftId: "draft-1",
        bodySha256: VALID_SHA_A,
        reviewCaliber: "self_check",
        overallScore: 8.5,
        p0Count: 0,
        p1Count: 0,
        verdict: "pass",
      }
      const makeInvalidInput = (patch: Record<string, unknown>) => {
        const raw: Record<string, unknown> = { ...base, ...patch }
        return JSON.parse(JSON.stringify(raw))
      }

      await expect(appendReviewLedgerEntry("/proj/b", { ...base, chapterNumber: 0 }, deps)).rejects.toThrow(
        /Invalid chapterNumber/,
      )
      await expect(appendReviewLedgerEntry("/proj/b", { ...base, draftId: "bad\u0007id" }, deps)).rejects.toThrow(
        /Invalid draftId/,
      )
      await expect(appendReviewLedgerEntry("/proj/b", { ...base, bodySha256: "not-a-sha" }, deps)).rejects.toThrow(
        /Invalid bodySha256/,
      )
      await expect(
        appendReviewLedgerEntry("/proj/b", makeInvalidInput({ reviewCaliber: "unknown_caliber" }), deps),
      ).rejects.toThrow(/Invalid reviewCaliber/)
      await expect(appendReviewLedgerEntry("/proj/b", { ...base, overallScore: 10.5 }, deps)).rejects.toThrow(
        /Invalid overallScore/,
      )
      await expect(appendReviewLedgerEntry("/proj/b", { ...base, minDimScore: -1 }, deps)).rejects.toThrow(
        /Invalid minDimScore/,
      )
      await expect(appendReviewLedgerEntry("/proj/b", { ...base, p0Count: -1 }, deps)).rejects.toThrow(
        /Invalid p0Count/,
      )
      await expect(appendReviewLedgerEntry("/proj/b", { ...base, p1Count: 1.5 }, deps)).rejects.toThrow(
        /Invalid p1Count/,
      )
      await expect(appendReviewLedgerEntry("/proj/b", { ...base, nowMs: -10 }, deps)).rejects.toThrow(
        /Invalid nowMs/,
      )
      await expect(
        appendReviewLedgerEntry("/proj/b", makeInvalidInput({ dimensions: [] }), deps),
      ).rejects.toThrow(/Invalid dimensions/)
      await expect(
        appendReviewLedgerEntry("/proj/b", { ...base, campaignId: "bad\nline" }, deps),
      ).rejects.toThrow(/Invalid campaignId/)
      await expect(
        appendReviewLedgerEntry("/proj/b", makeInvalidInput({ campaignId: 123 }), deps),
      ).rejects.toThrow(/Invalid campaignId/)
      await expect(
        appendReviewLedgerEntry("/proj/b", makeInvalidInput({ verdict: 123 }), deps),
      ).rejects.toThrow(/Invalid verdict/)
    })

    it("损坏 JSON、错误 schemaVersion、空文件、非法条目或非 ENOENT I/O 错误一律 fail-closed", async () => {
      const ledgerPath = "/proj/bad/.novel/review-ledger.json"

      // 非 ENOENT I/O 错（如 EACCES）不得静默降级
      const permDeps: ReviewLedgerStorageDeps = {
        readFile: async () => {
          throw new Error("EACCES: permission denied")
        },
        withProjectLock: async (_k, fn) => fn(),
      }
      await expect(loadReviewLedger("/proj/bad", permDeps)).rejects.toThrow(/Failed to read/)

      // 空文件
      await expect(
        loadReviewLedger("/proj/bad", createMemoryDeps({ [ledgerPath]: "   " }).deps),
      ).rejects.toThrow(/Corrupt .* empty/)

      // 语法损坏
      await expect(
        loadReviewLedger("/proj/bad", createMemoryDeps({ [ledgerPath]: "{broken" }).deps),
      ).rejects.toThrow(/Corrupt /)

      // 根节点非对象
      await expect(
        loadReviewLedger("/proj/bad", createMemoryDeps({ [ledgerPath]: "[]" }).deps),
      ).rejects.toThrow(/root must be a JSON object/)

      // schemaVersion 错误
      await expect(
        loadReviewLedger("/proj/bad", createMemoryDeps({ [ledgerPath]: JSON.stringify({ schemaVersion: 2, entries: [] }) }).deps),
      ).rejects.toThrow(/unsupported schemaVersion/)

      // entries 非数组
      await expect(
        loadReviewLedger("/proj/bad", createMemoryDeps({ [ledgerPath]: JSON.stringify({ schemaVersion: 1, entries: {} }) }).deps),
      ).rejects.toThrow(/entries must be an array/)

      // entries 元素非对象
      await expect(
        loadReviewLedger("/proj/bad", createMemoryDeps({ [ledgerPath]: JSON.stringify({ schemaVersion: 1, entries: ["bad"] }) }).deps),
      ).rejects.toThrow(/entries\[0\] must be an object/)

      // entries 元素 modelFamily 非法
      const badEntry = { ...makeEntry(), writerModelFamily: "bogus" }
      await expect(
        loadReviewLedger(
          "/proj/bad",
          createMemoryDeps({ [ledgerPath]: JSON.stringify({ schemaVersion: 1, entries: [badEntry] }) }).deps,
        ),
      ).rejects.toThrow(/Invalid entries\[0\]\.writerModelFamily/)

      // BOM 前缀 + 缺省 updatedAt 与缺失模型字符串字段的合法文件正常读取
      const rawEntryWithoutModels = {
        ...makeEntry({ campaignId: "camp-loaded" }),
        writerModel: undefined,
        reviewerModel: undefined,
      }
      const bomRaw = `\uFEFF${JSON.stringify({ schemaVersion: 1, entries: [rawEntryWithoutModels] })}`
      const okLoaded = await loadReviewLedger("/proj/bad", createMemoryDeps({ [ledgerPath]: bomRaw }).deps)
      expect(okLoaded.entries).toHaveLength(1)
      expect(okLoaded.entries[0].writerModel).toBe("")
      expect(okLoaded.entries[0].reviewerModel).toBe("")
      expect(okLoaded.entries[0].campaignId).toBe("camp-loaded")
      expect(okLoaded.updatedAt).toBe("")
    })
  })

  describe("buildReviewLedgerHeatmap (跨口径热力图、重制 Δscore 与低分 Top-N 精修单)", () => {
    it("空账本或筛选无命中时返回稳定的空报告结构", () => {
      const empty = buildReviewLedgerHeatmap({ schemaVersion: 1, entries: [], updatedAt: "" })
      expect(empty.totalMatchedEntries).toBe(0)
      expect(empty.chapterCount).toBe(0)
      expect(empty.latestOverallAverage).toBeNull()
      expect(empty.baselineOverallAverage).toBeNull()
      expect(empty.averageDeltaScore).toBeNull()
      expect(empty.weakestOverallDimension).toBeNull()
      expect(empty.chapters).toEqual([])
      expect(empty.lowScoreQueue).toEqual([])
    })

    it("计算每章基线 vs 重制后 Δscore、口径分布、维度均值/短板维度与低分 Top-N 排序", () => {
      const entries: ReviewLedgerEntry[] = [
        // Ch1：早期主编 8.2 -> 冷盲异构重制 9.2 (Δ = +1.0)
        makeEntry({
          entryId: "ch1-v1",
          chapterNumber: 1,
          draftId: "d1-v1",
          reviewCaliber: "chief_editor",
          dimensions: { plot: 8.2, pacing: 8.0, style: 8.4 },
          overallScore: 8.2,
          minDimScore: 8.0,
          p0Count: 0,
          p1Count: 2,
          verdict: "revise",
          recordedAt: "2026-12-20T10:00:00.000Z",
        }),
        makeEntry({
          entryId: "ch1-v2",
          chapterNumber: 1,
          draftId: "d1-v2",
          bodySha256: VALID_SHA_B,
          reviewCaliber: "cold_blind_hetero",
          dimensions: { plot: 9.4, pacing: 9.0, style: 9.2 },
          overallScore: 9.2,
          minDimScore: 9.0,
          p0Count: 0,
          p1Count: 0,
          verdict: "pass",
          campaignId: "camp-1",
          recordedAt: "2026-12-25T10:00:00.000Z",
        }),
        // Ch2：重制后反而回落 9.1 -> 8.6 (Δ = -0.5)，且短板在 pacing=8.1
        makeEntry({
          entryId: "ch2-v1",
          chapterNumber: 2,
          draftId: "d2-v1",
          reviewCaliber: "chief_editor",
          dimensions: { plot: 9.2, pacing: 9.0, style: 9.1 },
          overallScore: 9.1,
          minDimScore: 9.0,
          p0Count: 0,
          p1Count: 0,
          verdict: "pass",
          recordedAt: "2026-12-21T10:00:00.000Z",
        }),
        makeEntry({
          entryId: "ch2-v2",
          chapterNumber: 2,
          draftId: "d2-v2",
          bodySha256: VALID_SHA_C,
          reviewCaliber: "cold_blind_hetero",
          dimensions: { plot: 9.0, pacing: 8.1, style: 8.7 },
          overallScore: 8.6,
          minDimScore: 8.1,
          p0Count: 0,
          p1Count: 2,
          verdict: "revise",
          campaignId: "camp-1",
          recordedAt: "2026-12-26T10:00:00.000Z",
        }),
        // Ch3：虽总分 8.9 但有 1 个 P0 阻断，必须排在精修队列第 1 位（Consistency P0 > Quality）
        makeEntry({
          entryId: "ch3-v1",
          chapterNumber: 3,
          draftId: "d3-v1",
          reviewCaliber: "cold_blind_hetero",
          dimensions: { plot: 9.1, pacing: 8.7, style: 8.9 },
          overallScore: 8.9,
          minDimScore: 8.7,
          p0Count: 1,
          p1Count: 1,
          verdict: "reject",
          campaignId: "camp-1",
          recordedAt: "2026-12-27T10:00:00.000Z",
        }),
      ]

      const report = buildReviewLedgerHeatmap(entries, { topN: 2 })
      expect(report.totalMatchedEntries).toBe(5)
      expect(report.chapterCount).toBe(3)
      expect(report.caliberDistribution).toEqual({
        cold_blind_hetero: 3,
        chief_editor: 2,
        self_check: 0,
      })

      expect(report.improvedChapters).toBe(1)
      expect(report.regressedChapters).toBe(1)
      expect(report.unchangedChapters).toBe(1)
      expect(report.baselineOverallAverage).toBe(8.73)
      expect(report.latestOverallAverage).toBe(8.9)
      expect(report.averageDeltaScore).toBe(0.17)

      // 验证 Ch1 Δscore = +1.0, Ch2 Δscore = -0.5, Ch3 Δscore = 0
      expect(report.chapters[0].deltaScore).toBe(1)
      expect(report.chapters[0].deltaMinDimScore).toBe(1)
      expect(report.chapters[0].caliberBreakdown).toEqual({
        cold_blind_hetero: 1,
        chief_editor: 1,
        self_check: 0,
      })
      expect(report.chapters[1].deltaScore).toBe(-0.5)
      expect(report.chapters[1].weakestDimension).toEqual({ name: "pacing", score: 8.1 })
      expect(report.chapters[2].deltaScore).toBe(0)

      // 验证全局短板维度：pacing = (9.0 + 8.1 + 8.7)/3 = 8.6 最低
      expect(report.weakestOverallDimension).toEqual({
        dimension: "pacing",
        averageScore: 8.6,
        minScore: 8.1,
        maxScore: 9,
        sampleCount: 3,
      })

      // 验证低分 Top-2 精修单：Ch3 (p0=1) 第 1，Ch2 (overall=8.6) 第 2
      expect(report.lowScoreQueue).toHaveLength(2)
      expect(report.lowScoreQueue[0].rank).toBe(1)
      expect(report.lowScoreQueue[0].chapterNumber).toBe(3)
      expect(report.lowScoreQueue[0].priorityReasons.some((r) => r.includes("P0"))).toBe(true)
      expect(report.lowScoreQueue[1].rank).toBe(2)
      expect(report.lowScoreQueue[1].chapterNumber).toBe(2)
      expect(report.lowScoreQueue[1].priorityReasons.some((r) => r.includes("回落"))).toBe(true)
    })

    it("支持按 reviewCaliber / campaignId / chapterRange / baselineCaliber / lowScoreThreshold 筛选与确定性排序", () => {
      const entries: ReviewLedgerEntry[] = [
        // 同时间戳乱序测试 + 无维度 + 高分抽检原因测试
        makeEntry({
          entryId: "ch5-b",
          chapterNumber: 5,
          reviewCaliber: "self_check",
          dimensions: {},
          overallScore: 9.5,
          minDimScore: 9.5,
          p0Count: 0,
          p1Count: 0,
          campaignId: "camp-A",
          recordedAt: "not-a-timestamp",
        }),
        makeEntry({
          entryId: "ch5-a",
          chapterNumber: 5,
          reviewCaliber: "cold_blind_hetero",
          dimensions: {},
          overallScore: 9.5,
          minDimScore: 9.5,
          p0Count: 0,
          p1Count: 0,
          campaignId: "camp-A",
          recordedAt: "not-a-timestamp",
        }),
        makeEntry({
          entryId: "ch6-1",
          chapterNumber: 6,
          reviewCaliber: "cold_blind_hetero",
          dimensions: { plot: 9.0, pacing: 8.5 },
          overallScore: 8.8,
          minDimScore: 8.5,
          p0Count: 0,
          p1Count: 1,
          campaignId: "camp-A",
          recordedAt: "2026-12-28T10:00:00.000Z",
        }),
        makeEntry({
          entryId: "ch7-1",
          chapterNumber: 7,
          reviewCaliber: "cold_blind_hetero",
          dimensions: { plot: 9.0, pacing: 8.8 },
          overallScore: 8.8,
          minDimScore: 8.8,
          p0Count: 0,
          p1Count: 3,
          campaignId: "camp-A",
          recordedAt: "2026-12-28T10:00:00.000Z",
        }),
        makeEntry({
          entryId: "ch8-1",
          chapterNumber: 8,
          reviewCaliber: "cold_blind_hetero",
          dimensions: { plot: 9.0, pacing: 8.8 },
          overallScore: 8.8,
          minDimScore: 8.8,
          p0Count: 0,
          p1Count: 1,
          campaignId: "camp-A",
          recordedAt: "2026-12-28T10:00:00.000Z",
        }),
        makeEntry({
          entryId: "ch9-other",
          chapterNumber: 9,
          reviewCaliber: "chief_editor",
          dimensions: { plot: 7.0 },
          overallScore: 7.0,
          minDimScore: 7.0,
          p0Count: 0,
          p1Count: 0,
          campaignId: "camp-B",
          recordedAt: "2026-12-28T10:00:00.000Z",
        }),
      ]

      // 单口径 + campaignId + chapterRange 筛选
      const filtered = buildReviewLedgerHeatmap(entries, {
        reviewCaliber: "cold_blind_hetero",
        campaignId: "camp-A",
        chapterRange: { start: 5, end: 8 },
        lowScoreThreshold: 9.0,
      })
      expect(filtered.chapterCount).toBe(4)
      // lowScoreThreshold=9.0 排除 Ch5 (9.5)，保留 Ch6/Ch7/Ch8
      // 同 overall=8.8 时：Ch6 (minDim=8.5) < Ch7 (minDim=8.8, p1=3) < Ch8 (minDim=8.8, p1=1)
      expect(filtered.lowScoreQueue.map((item) => item.chapterNumber)).toEqual([6, 7, 8])

      // 多口径数组 + baselineCaliber + 空 threshold 抽检高分章
      const multi = buildReviewLedgerHeatmap(entries, {
        reviewCaliber: ["self_check", "cold_blind_hetero"],
        chapterRange: { start: 5, end: 5 },
        baselineCaliber: "self_check",
      })
      expect(multi.chapters[0].baselineEntryId).toBe("ch5-b")
      expect(multi.chapters[0].latestEntryId).toBe("ch5-a")
      expect(multi.chapters[0].weakestDimension).toBeNull()
      expect(multi.lowScoreQueue[0].priorityReasons).toEqual(["按低分排序纳入精修抽检队列"])

      // 空数组口径表示不筛选口径，且覆盖同分同 P0/P1 时按章号升序 tie-break、无维度低分原因、baselineCaliber 回退
      const tieEntries: ReviewLedgerEntry[] = [
        makeEntry({
          entryId: "tie-11",
          chapterNumber: 11,
          reviewCaliber: "chief_editor",
          dimensions: {},
          overallScore: 8.5,
          minDimScore: 8.5,
          p0Count: 0,
          p1Count: 0,
          recordedAt: "2026-12-28T10:00:00.000Z",
        }),
        makeEntry({
          entryId: "tie-10",
          chapterNumber: 10,
          reviewCaliber: "chief_editor",
          dimensions: {},
          overallScore: 8.5,
          minDimScore: 8.5,
          p0Count: 0,
          p1Count: 0,
          recordedAt: "2026-12-28T10:00:00.000Z",
        }),
      ]
      const tieReport = buildReviewLedgerHeatmap(tieEntries, {
        reviewCaliber: [],
        baselineCaliber: "cold_blind_hetero",
      })
      expect(tieReport.weakestOverallDimension).toBeNull()
      expect(tieReport.lowScoreQueue.map((item) => item.chapterNumber)).toEqual([10, 11])
      expect(tieReport.lowScoreQueue[0].priorityReasons.some((r) => r.includes("短板维度分 8.5 低于 9.0"))).toBe(true)
    })
  })
})
