// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { invalidateChapterCache } from "@/lib/novel/chapter"
import {
  REVIEW_LEDGER_FILE,
  reviewLedgerFilePath,
  type AppendReviewLedgerEntryInput,
  type ChapterDraft,
  type ReviewLedgerEntry,
} from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { logger } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import { MAX_MECHANICAL_GATE_TEXT_CHARS } from "./state-bridge-types"

const virtualFs = new Map<string, string>()
const virtualMtimes = new Map<string, number>()
const virtualDirs = new Map<string, FileNode[]>()
const virtualReadErrors = new Map<string, Error>()
const virtualDirErrors = new Map<string, Error>()
const virtualMtimeErrors = new Map<string, Error>()
const virtualFileExistsErrors = new Map<string, Error>()

function norm(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "")
}

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: vi.fn(async (path: string) => {
      const key = norm(path)
      const err = virtualFileExistsErrors.get(key)
      if (err) throw err
      return virtualFs.has(key) || virtualDirs.has(key)
    }),
    readFile: vi.fn(async (path: string) => {
      const key = norm(path)
      const err = virtualReadErrors.get(key)
      if (err) throw err
      if (!virtualFs.has(key)) {
        throw new Error(`ENOENT: no such file or directory, open '${key}'`)
      }
      return virtualFs.get(key)!
    }),
    readFileAsBase64: vi.fn(async (path: string) => {
      const key = norm(path)
      const err = virtualReadErrors.get(key)
      if (err) throw err
      if (!virtualFs.has(key)) {
        throw new Error(`ENOENT: no such file or directory, open '${key}'`)
      }
      const raw = virtualFs.get(key)!
      return { base64: Buffer.from(raw, "utf-8").toString("base64") }
    }),
    writeFile: vi.fn(async (path: string, content: string) => {
      const key = norm(path)
      virtualFs.set(key, content)
      virtualMtimes.set(key, Date.now())
    }),
    writeFileAtomic: vi.fn(async (path: string, content: string) => {
      const key = norm(path)
      virtualFs.set(key, content)
      virtualMtimes.set(key, Date.now())
    }),
    createDirectory: vi.fn(async () => undefined),
    listDirectory: vi.fn(async (path: string) => {
      const key = norm(path)
      const err = virtualDirErrors.get(key)
      if (err) throw err
      if (virtualDirs.has(key)) return virtualDirs.get(key)!
      throw new Error(`ENOENT: no such directory '${key}'`)
    }),
    getFileModifiedTime: vi.fn(async (path: string) => {
      const key = norm(path)
      const err = virtualMtimeErrors.get(key)
      if (err) throw err
      if (virtualMtimes.has(key)) return virtualMtimes.get(key)!
      return Date.parse("2026-09-01T12:00:00.000Z")
    }),
  }
})

import {
  enforceDraftReviewHeterogeneousGate,
  isReviewCaliber,
  parseDraftReviewLedgerMeta,
  persistDraftReviewLedgerBestEffort,
  type PersistDraftReviewLedgerInput,
} from "./draft-record-review-ledger"
import {
  handleAuditReviewLedgerHeatmap,
  handleCanonWorldReplayDiff,
  handleGateCheckSocialAddress,
  handleGateCheckZhProofread,
  handleOpsProductionCockpit,
  handleOpsRefactorPlan,
  handleReviewCastBalance,
  handleRulesGetCanonicalTerms,
  handleRulesUpsertCanonicalTerms,
} from "./w4-exposure-handlers"
import {
  isCanonicalTermCategory,
  isEraPackId,
  isPlainObject,
  isProofreadRuleCategory,
  isSocialAddressRuleLike,
  loadCockpitProjectInputs,
  parseIncomingCanonicalTerm,
  parseRefactorOperation,
  readOptionalAliasMap,
  readOptionalFiniteNumber,
  readOptionalStringArray,
  resolveGateTargetText,
} from "./w4-exposure-helpers"

const PROJECT = "/books/w4-cov"

function seedFile(relOrAbs: string, content: string, mtimeMs?: number): string {
  const full = relOrAbs.startsWith("/") ? norm(relOrAbs) : norm(`${PROJECT}/${relOrAbs}`)
  virtualFs.set(full, content)
  if (mtimeMs !== undefined) virtualMtimes.set(full, mtimeMs)
  return full
}

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "draft_ch05_r1",
    chapterName: "第5章 破局",
    content: "林砚推开书房木门，窗外秋雨敲打青瓦。\n他沉声道：“此事不可声张。”\n",
    createdAt: Date.parse("2026-09-01T08:00:00.000Z"),
    status: "draft",
    revisionRound: 1,
    ...overrides,
  }
}

function makePersistInput(
  overrides: Partial<PersistDraftReviewLedgerInput> = {},
): PersistDraftReviewLedgerInput {
  return {
    projectPath: PROJECT,
    draftId: "draft_ch05_r1",
    draftChapterNumber: 5,
    bodySha256: "a".repeat(64),
    recordedAt: "2026-09-05T10:00:00.000Z",
    meta: {},
    overallScore: 8.8,
    dimensionScores: { thrill: 8.9, pacing: 8.7 },
    effectiveGates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
    overallVerdict: "pass",
    mechanicalP0Count: 0,
    mechanicalP1Count: 0,
    hasListDraftsOverride: false,
    hasReadDraftOverride: false,
    ...overrides,
  }
}

function makeStubLedgerEntry(
  payload: AppendReviewLedgerEntryInput,
  index = 1,
): ReviewLedgerEntry {
  const overallScore = payload.overallScore ?? 8.5
  const dimensions = payload.dimensions ?? {}
  const dimValues = Object.values(dimensions)
  const minDimScore =
    payload.minDimScore ?? (dimValues.length > 0 ? Math.min(...dimValues) : overallScore)
  return {
    entryId: `rev_ch${String(payload.chapterNumber).padStart(4, "0")}_${index}`,
    chapterNumber: payload.chapterNumber,
    draftId: payload.draftId,
    bodySha256: payload.bodySha256,
    writerModel: payload.writerModel ?? "unknown",
    writerModelFamily: "claude",
    reviewerModel: payload.reviewerModel ?? "unknown",
    reviewerModelFamily: "gemini",
    reviewCaliber: payload.reviewCaliber,
    dimensions,
    overallScore,
    minDimScore,
    p0Count: payload.p0Count,
    p1Count: payload.p1Count,
    verdict: payload.verdict,
    ...(payload.campaignId !== undefined ? { campaignId: payload.campaignId } : {}),
    recordedAt: payload.recordedAt ?? "2026-09-05T10:00:00.000Z",
  }
}

describe("W4 高覆盖补充单测：handlers / helpers / draft-record-review-ledger", () => {
  beforeEach(() => {
    virtualFs.clear()
    virtualMtimes.clear()
    virtualDirs.clear()
    virtualReadErrors.clear()
    virtualDirErrors.clear()
    virtualMtimeErrors.clear()
    virtualFileExistsErrors.clear()
    invalidateChapterCache()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  // ────────────────────────────────────────────────────────────────
  // 1. draft-record-review-ledger.ts
  // ────────────────────────────────────────────────────────────────
  describe("1. draft-record-review-ledger 全分支覆盖", () => {
    it("isReviewCaliber 精准区分合法口径、非法字符串与非字符串", () => {
      expect(isReviewCaliber("cold_blind_hetero")).toBe(true)
      expect(isReviewCaliber("chief_editor")).toBe(true)
      expect(isReviewCaliber("self_check")).toBe(true)
      expect(isReviewCaliber("invalid_caliber")).toBe(false)
      expect(isReviewCaliber("")).toBe(false)
      expect(isReviewCaliber(123)).toBe(false)
      expect(isReviewCaliber(null)).toBe(false)
      expect(isReviewCaliber(undefined)).toBe(false)
    })

    it("parseDraftReviewLedgerMeta 校验缺省值、全量合法字段与各类非法参数", () => {
      expect(parseDraftReviewLedgerMeta({}, "draft.record_review")).toEqual({})
      expect(
        parseDraftReviewLedgerMeta(
          {
            writerModel: null,
            reviewerModel: undefined,
            reviewCaliber: null,
            requireHeterogeneousModel: undefined,
            campaignId: null,
          },
          "draft.record_review",
        ),
      ).toEqual({})

      expect(
        parseDraftReviewLedgerMeta(
          {
            writerModel: " claude-sonnet-4-5 ",
            reviewerModel: " gemini-2.5-pro ",
            reviewCaliber: "chief_editor",
            requireHeterogeneousModel: true,
            campaignId: " camp-01 ",
          },
          "draft.record_review",
        ),
      ).toEqual({
        writerModel: "claude-sonnet-4-5",
        reviewerModel: "gemini-2.5-pro",
        reviewCaliber: "chief_editor",
        requireHeterogeneousModel: true,
        campaignId: "camp-01",
      })

      expect(() =>
        parseDraftReviewLedgerMeta({ reviewCaliber: "bogus" }, "draft.record_review"),
      ).toThrow(/reviewCaliber 必须是/)
      expect(() =>
        parseDraftReviewLedgerMeta({ reviewCaliber: 42 }, "draft.record_review"),
      ).toThrow(/reviewCaliber 必须是/)
      expect(() =>
        parseDraftReviewLedgerMeta({ requireHeterogeneousModel: "yes" }, "draft.record_review"),
      ).toThrow(/boolean/)
      expect(() =>
        parseDraftReviewLedgerMeta({ writerModel: "   " }, "draft.record_review"),
      ).toThrow(/空白字符串/)
      expect(() =>
        parseDraftReviewLedgerMeta({ campaignId: "bad\nline" }, "draft.record_review"),
      ).toThrow(/控制字符/)
    })

    it("enforceDraftReviewHeterogeneousGate 覆盖无信号早退、单模型跳过、异构通过与三类阻断", () => {
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined)

      expect(enforceDraftReviewHeterogeneousGate({})).toBeUndefined()
      expect(enforceDraftReviewHeterogeneousGate({ campaignId: "only-camp" })).toBeUndefined()

      // 仅传单边模型且未开启硬闸：触发 normalized || undefined 的双向分支
      const onlyWriter = enforceDraftReviewHeterogeneousGate({ writerModel: "claude-sonnet-4" })
      expect(onlyWriter?.ok).toBe(true)
      expect(onlyWriter?.code).toBe("HETERO_CHECK_SKIPPED")

      const onlyReviewer = enforceDraftReviewHeterogeneousGate({ reviewerModel: "gemini-2.5-pro" })
      expect(onlyReviewer?.ok).toBe(true)
      expect(onlyReviewer?.code).toBe("HETERO_CHECK_SKIPPED")

      // 开启硬闸 + 异构模型 -> 通过
      const passed = enforceDraftReviewHeterogeneousGate({
        writerModel: "anthropic/claude-sonnet-4-5",
        reviewerModel: "openai/gpt-5",
        reviewCaliber: "cold_blind_hetero",
        requireHeterogeneousModel: true,
      })
      expect(passed?.ok).toBe(true)
      expect(passed?.code).toBe("HETERO_MODEL_VERIFIED")
      expect(warnSpy).not.toHaveBeenCalled()

      // 开启硬闸 + 同家族 -> 打 warn 并抛 SAME_MODEL_FAMILY_SELF_REVIEW
      expect(() =>
        enforceDraftReviewHeterogeneousGate({
          writerModel: "claude-sonnet-4-5",
          reviewerModel: "claude-opus-4-6",
          requireHeterogeneousModel: true,
        }),
      ).toThrow(/SAME_MODEL_FAMILY_SELF_REVIEW/)
      expect(warnSpy).toHaveBeenCalledTimes(1)

      // 开启硬闸 + 缺失审稿模型 -> 抛 MISSING_MODEL_IDENTITY_FOR_HETERO_REVIEW
      expect(() =>
        enforceDraftReviewHeterogeneousGate({
          writerModel: "claude-sonnet-4-5",
          requireHeterogeneousModel: true,
        }),
      ).toThrow(/MISSING_MODEL_IDENTITY_FOR_HETERO_REVIEW/)

      // 开启硬闸 + 未知家族 -> 抛 UNKNOWN_MODEL_FAMILY_FOR_HETERO_REVIEW
      expect(() =>
        enforceDraftReviewHeterogeneousGate({
          writerModel: "claude-sonnet-4-5",
          reviewerModel: "local-finetune-v1",
          requireHeterogeneousModel: true,
        }),
      ).toThrow(/UNKNOWN_MODEL_FAMILY_FOR_HETERO_REVIEW/)
    })

    it("persistDraftReviewLedgerBestEffort 覆盖早退、纯 mock 自动跳过、显式跳过与无效章号", async () => {
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined)
      const appendSpy = vi.fn(async (_p: string, payload: AppendReviewLedgerEntryInput) => {
        const entry = makeStubLedgerEntry(payload)
        return {
          entry,
          latestPointer: { ...entry, ledgerFile: REVIEW_LEDGER_FILE },
          totalEntries: 1,
          ledgerPath: `${PROJECT}/${REVIEW_LEDGER_FILE}`,
        }
      })

      // 1) 无显式信号且无分数信号（dimensionScores 含 NaN/Infinity 被过滤光）
      const noSignals = await persistDraftReviewLedgerBestEffort(
        makePersistInput({
          meta: {},
          overallScore: null,
          dimensionScores: {
            thrill: Number.NaN,
            pacing: Number.POSITIVE_INFINITY,
          },
          appendReviewLedger: appendSpy,
        }),
      )
      expect(noSignals).toBeUndefined()
      expect(appendSpy).not.toHaveBeenCalled()

      // 2) skipReviewLedgerPersistence=true 强制跳过
      const forcedSkip = await persistDraftReviewLedgerBestEffort(
        makePersistInput({
          meta: { writerModel: "claude-sonnet-4", reviewerModel: "gpt-5" },
          skipReviewLedgerPersistence: true,
          appendReviewLedger: appendSpy,
        }),
      )
      expect(forcedSkip).toBeUndefined()
      expect(appendSpy).not.toHaveBeenCalled()

      // 3) 纯 mock 单测场景自动跳过（无 appendReviewLedger、hasListDraftsOverride=true、hasReadDraftOverride=false、无 explicit 信号）
      const pureMockSkip = await persistDraftReviewLedgerBestEffort(
        makePersistInput({
          meta: {},
          overallScore: 9.0,
          hasListDraftsOverride: true,
          hasReadDraftOverride: false,
          appendReviewLedger: undefined,
          skipReviewLedgerPersistence: undefined,
        }),
      )
      expect(pureMockSkip).toBeUndefined()
      expect(virtualFs.has(norm(reviewLedgerFilePath(PROJECT)))).toBe(false)

      // 4) 无效章号（undefined / 0 / -1 / 1.5）打 warn 并返回 undefined
      for (const badChapter of [undefined, 0, -1, 1.5]) {
        const res = await persistDraftReviewLedgerBestEffort(
          makePersistInput({
            draftChapterNumber: badChapter,
            appendReviewLedger: appendSpy,
          }),
        )
        expect(res).toBeUndefined()
      }
      expect(warnSpy).toHaveBeenCalledTimes(4)
      expect(appendSpy).not.toHaveBeenCalled()
    })

    it("persistDraftReviewLedgerBestEffort 覆盖 payload 口径推导、P0/P1 保底、overallScore 三态、默认落盘与异常降级", async () => {
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined)
      const captured: AppendReviewLedgerEntryInput[] = []
      const appendMock = vi.fn(async (_p: string, payload: AppendReviewLedgerEntryInput) => {
        captured.push(payload)
        const entry = makeStubLedgerEntry(payload, captured.length)
        return {
          entry,
          latestPointer: { ...entry, ledgerFile: REVIEW_LEDGER_FILE },
          totalEntries: captured.length,
          ledgerPath: `${PROJECT}/${REVIEW_LEDGER_FILE}`,
        }
      })

      // A) 缺省 reviewCaliber + requireHeterogeneousModel=true -> cold_blind_hetero；
      //    consistency/anti_ai 均为 fail 且机械计数为 0 -> P0=1, P1=1；
      //    overallScore=null + 有效维度（混入 NaN/undefined） -> payload 不传 overallScore
      const ptrA = await persistDraftReviewLedgerBestEffort(
        makePersistInput({
          meta: {
            writerModel: "claude-sonnet-4",
            reviewerModel: "gemini-2.5-pro",
            requireHeterogeneousModel: true,
            campaignId: "camp-a",
          },
          overallScore: null,
          dimensionScores: {
            thrill: 8.6,
            pacing: Number.NaN,
            character: undefined,
          },
          effectiveGates: { consistency: "fail", anti_ai: "fail", quality: "warning" },
          overallVerdict: "fail",
          mechanicalP0Count: 0,
          mechanicalP1Count: 0,
          appendReviewLedger: appendMock,
        }),
      )
      expect(ptrA?.ledgerFile).toBe(REVIEW_LEDGER_FILE)
      expect(captured[0]?.reviewCaliber).toBe("cold_blind_hetero")
      expect(captured[0]?.p0Count).toBe(1)
      expect(captured[0]?.p1Count).toBe(1)
      expect(captured[0]?.dimensions).toEqual({ thrill: 8.6 })
      expect("overallScore" in (captured[0] ?? {})).toBe(false)
      expect(captured[0]?.campaignId).toBe("camp-a")

      // B) 缺省 reviewCaliber + requireHeterogeneousModel 未启用 -> self_check；
      //    overallScore=null 且 dimensionScores=null（仅靠 campaignId 触发） -> overallScore=0；
      //    consistency/anti_ai=fail 且机械计数 > 1 -> 保留原始计数
      const ptrB = await persistDraftReviewLedgerBestEffort(
        makePersistInput({
          meta: { campaignId: "camp-b" },
          overallScore: null,
          dimensionScores: null,
          effectiveGates: { consistency: "fail", anti_ai: "fail", quality: "pass" },
          overallVerdict: "fail",
          mechanicalP0Count: 3,
          mechanicalP1Count: 4,
          appendReviewLedger: appendMock,
        }),
      )
      expect(ptrB).toBeDefined()
      expect(captured[1]?.reviewCaliber).toBe("self_check")
      expect(captured[1]?.overallScore).toBe(0)
      expect(captured[1]?.p0Count).toBe(3)
      expect(captured[1]?.p1Count).toBe(4)

      // C) skipReviewLedgerPersistence=false 且不注入 appendReviewLedger -> 走真实 appendReviewLedgerEntry 落虚拟盘
      const ptrReal = await persistDraftReviewLedgerBestEffort(
        makePersistInput({
          meta: {
            writerModel: "claude-sonnet-4",
            reviewerModel: "gpt-5",
            reviewCaliber: "chief_editor",
          },
          overallScore: 9.1,
          dimensionScores: { thrill: 9.2, pacing: 9.0 },
          skipReviewLedgerPersistence: false,
          hasListDraftsOverride: true,
          hasReadDraftOverride: false,
          appendReviewLedger: undefined,
        }),
      )
      expect(ptrReal?.reviewCaliber).toBe("chief_editor")
      expect(ptrReal?.overallScore).toBe(9.1)
      expect(virtualFs.has(norm(reviewLedgerFilePath(PROJECT)))).toBe(true)

      // D) hasReadDraftOverride=true 即使无 explicit 信号也不跳过
      const ptrReadDraft = await persistDraftReviewLedgerBestEffort(
        makePersistInput({
          meta: {},
          overallScore: 8.4,
          hasListDraftsOverride: true,
          hasReadDraftOverride: true,
          appendReviewLedger: undefined,
        }),
      )
      expect(ptrReadDraft?.overallScore).toBe(8.4)

      // E) appendFn 抛异常 -> best-effort 打 warn 返回 undefined
      const degraded = await persistDraftReviewLedgerBestEffort(
        makePersistInput({
          meta: { reviewerModel: "gpt-5" },
          appendReviewLedger: async () => {
            throw new Error("EIO: simulated failure")
          },
        }),
      )
      expect(degraded).toBeUndefined()
      expect(warnSpy).toHaveBeenCalledTimes(1)
    })
  })

  // ────────────────────────────────────────────────────────────────
  // 2. w4-exposure-helpers.ts 基础校验、正文解析与重构操作解析
  // ────────────────────────────────────────────────────────────────
  describe("2. w4-exposure-helpers 校验函数、正文解析与重构操作解析", () => {
    it("类型守卫谓词覆盖全部正反边界", () => {
      expect(isPlainObject({ a: 1 })).toBe(true)
      expect(isPlainObject(null)).toBe(false)
      expect(isPlainObject([])).toBe(false)
      expect(isPlainObject("str")).toBe(false)
      expect(isPlainObject(123)).toBe(false)

      expect(isCanonicalTermCategory("proper_noun")).toBe(true)
      expect(isCanonicalTermCategory("official_title")).toBe(true)
      expect(isCanonicalTermCategory("unknown")).toBe(false)
      expect(isCanonicalTermCategory(1)).toBe(false)

      expect(isEraPackId("none")).toBe(true)
      expect(isEraPackId("gufeng")).toBe(true)
      expect(isEraPackId("xianxia")).toBe(true)
      expect(isEraPackId("minguo")).toBe(true)
      expect(isEraPackId("scifi")).toBe(false)
      expect(isEraPackId(null)).toBe(false)

      expect(isProofreadRuleCategory("punctuation")).toBe(true)
      expect(isProofreadRuleCategory("placeholder")).toBe(true)
      expect(isProofreadRuleCategory("fake_rule")).toBe(false)
      expect(isProofreadRuleCategory(true)).toBe(false)

      expect(
        isSocialAddressRuleLike({ speaker: "甲", addressee: "乙", forbiddenTerms: ["老乙"] }),
      ).toBe(true)
      expect(isSocialAddressRuleLike(null)).toBe(false)
      expect(isSocialAddressRuleLike({ speaker: 1, addressee: "乙", forbiddenTerms: [] })).toBe(false)
      expect(isSocialAddressRuleLike({ speaker: "甲", addressee: 2, forbiddenTerms: [] })).toBe(false)
      expect(isSocialAddressRuleLike({ speaker: "甲", addressee: "乙", forbiddenTerms: "老乙" })).toBe(false)
    })

    it("readOptionalFiniteNumber / readOptionalStringArray / readOptionalAliasMap 覆盖边界与异常", () => {
      expect(readOptionalFiniteNumber({}, "x", 0, 10, "t")).toBeUndefined()
      expect(readOptionalFiniteNumber({ x: null }, "x", 0, 10, "t")).toBeUndefined()
      expect(readOptionalFiniteNumber({ x: 0 }, "x", 0, 10, "t")).toBe(0)
      expect(readOptionalFiniteNumber({ x: 10 }, "x", 0, 10, "t")).toBe(10)
      expect(() => readOptionalFiniteNumber({ x: "5" }, "x", 0, 10, "t")).toThrow(/有限数字/)
      expect(() => readOptionalFiniteNumber({ x: Number.NaN }, "x", 0, 10, "t")).toThrow(/有限数字/)
      expect(() => readOptionalFiniteNumber({ x: Number.POSITIVE_INFINITY }, "x", 0, 10, "t")).toThrow(/有限数字/)
      expect(() => readOptionalFiniteNumber({ x: -0.1 }, "x", 0, 10, "t")).toThrow(/有限数字/)
      expect(() => readOptionalFiniteNumber({ x: 10.1 }, "x", 0, 10, "t")).toThrow(/有限数字/)

      expect(readOptionalStringArray({}, "arr", "t")).toBeUndefined()
      expect(readOptionalStringArray({ arr: null }, "arr", "t")).toBeUndefined()
      expect(readOptionalStringArray({ arr: [] }, "arr", "t")).toEqual([])
      expect(readOptionalStringArray({ arr: [" 甲 ", "乙"] }, "arr", "t")).toEqual(["甲", "乙"])
      expect(() => readOptionalStringArray({ arr: "not-array" }, "arr", "t")).toThrow(/字符串数组/)
      expect(() => readOptionalStringArray({ arr: ["a", "b", "c"] }, "arr", "t", 2)).toThrow(/<= 2/)
      expect(() => readOptionalStringArray({ arr: ["a", "   "] }, "arr", "t")).toThrow(/非空字符串/)
      expect(() => readOptionalStringArray({ arr: [123] }, "arr", "t")).toThrow(/非空字符串/)

      expect(readOptionalAliasMap({}, "aliases", "t")).toBeUndefined()
      expect(readOptionalAliasMap({ aliases: null }, "aliases", "t")).toBeUndefined()
      expect(readOptionalAliasMap({ aliases: { " 林砚 ": [" 砚儿 ", "林郎"] } }, "aliases", "t")).toEqual({
        林砚: ["砚儿", "林郎"],
      })
      expect(() => readOptionalAliasMap({ aliases: [] }, "aliases", "t")).toThrow(/对象映射/)
      expect(() => readOptionalAliasMap({ aliases: { "  ": ["a"] } }, "aliases", "t")).toThrow(/字符串数组/)
      expect(() => readOptionalAliasMap({ aliases: { 林砚: "砚儿" } }, "aliases", "t")).toThrow(/字符串数组/)
      expect(() => readOptionalAliasMap({ aliases: { 林砚: ["  "] } }, "aliases", "t")).toThrow(/非法别名/)
      expect(() => readOptionalAliasMap({ aliases: { 林砚: [99] } }, "aliases", "t")).toThrow(/非法别名/)
    })

    it("resolveGateTargetText 覆盖 text / draftId / chapterNumber 全来源及失败分支", async () => {
      // 1) 三者全缺
      await expect(resolveGateTargetText({}, PROJECT, "gate.test")).rejects.toThrow(/必须提供/)

      // 2) text 路径：非法类型、空白、超长、合法带/不带 chapterNumber
      await expect(resolveGateTargetText({ text: 123 }, PROJECT, "gate.test")).rejects.toThrow(/非空字符串/)
      await expect(resolveGateTargetText({ text: "   \n\t " }, PROJECT, "gate.test")).rejects.toThrow(/非空字符串/)
      await expect(
        resolveGateTargetText({ text: "字".repeat(MAX_MECHANICAL_GATE_TEXT_CHARS + 1) }, PROJECT, "gate.test"),
      ).rejects.toThrow(/字符上限/)

      const directNoCh = await resolveGateTargetText({ text: "正文一段" }, PROJECT, "gate.test")
      expect(directNoCh).toEqual({ text: "正文一段", source: "text" })
      const directWithCh = await resolveGateTargetText(
        { text: "正文二段", chapterNumber: 8 },
        PROJECT,
        "gate.test",
      )
      expect(directWithCh).toEqual({ text: "正文二段", source: "text", chapterNumber: 8 })

      // 3) draftId 路径：非法格式、readDraft 命中（无章号 chapterName）与缺失、listDrafts 命中与缺失、默认 readChapterDraftById 命中与缺失
      await expect(
        resolveGateTargetText({ draftId: "bad/draft!" }, PROJECT, "gate.test"),
      ).rejects.toThrow(/非法 draftId/)

      await expect(
        resolveGateTargetText({ draftId: "draft_missing" }, PROJECT, "gate.test", {
          readDraft: async () => null,
        }),
      ).rejects.toThrow(/DRAFT_NOT_FOUND/)

      const fromReadDraftNoCh = await resolveGateTargetText(
        { draftId: "draft_prologue" },
        PROJECT,
        "gate.test",
        {
          readDraft: async () => makeDraft({ id: "draft_prologue", chapterName: "序幕", content: "序幕内容" }),
        },
      )
      expect(fromReadDraftNoCh).toEqual({
        text: "序幕内容",
        source: "draft",
        draftId: "draft_prologue",
      })

      const fromListDrafts = await resolveGateTargetText(
        { draftId: "draft_list_hit" },
        PROJECT,
        "gate.test",
        {
          listDrafts: async () => [
            makeDraft({ id: "draft_other", chapterName: "第1章" }),
            makeDraft({ id: "draft_list_hit", chapterName: "第9章 决战", content: "决战正文" }),
          ],
        },
      )
      expect(fromListDrafts).toEqual({
        text: "决战正文",
        source: "draft",
        draftId: "draft_list_hit",
        chapterNumber: 9,
      })

      await expect(
        resolveGateTargetText({ draftId: "draft_list_miss" }, PROJECT, "gate.test", {
          listDrafts: async () => [],
        }),
      ).rejects.toThrow(/DRAFT_NOT_FOUND/)

      // 默认走 readChapterDraftById：先测缺失，再写入虚拟盘测命中
      await expect(
        resolveGateTargetText({ draftId: "draft_disk_1" }, PROJECT, "gate.test"),
      ).rejects.toThrow(/DRAFT_NOT_FOUND/)

      seedFile(
        ".qm-drafts/draft_disk_1.md",
        "---\ndraft_id: draft_disk_1\nchapter_name: 第7章 惊变\nstatus: draft\ncreated_at: 1700000000000\n---\n\n惊变正文内容",
      )
      const fromDiskDraft = await resolveGateTargetText(
        { draftId: "draft_disk_1", chapterNumber: 12 },
        PROJECT,
        "gate.test",
      )
      expect(fromDiskDraft).toEqual({
        text: "惊变正文内容",
        source: "draft",
        draftId: "draft_disk_1",
        chapterNumber: 12,
      })

      // 4) chapterNumber 路径：listChapters 空、listChapters 命中（含 number 缺省回退与默认 readFile）、无 deps 走 findChapterFileByNumber 缺失与命中
      await expect(
        resolveGateTargetText({ chapterNumber: 1 }, PROJECT, "gate.test", {
          listChapters: async () => [],
        }),
      ).rejects.toThrow(/没有正式章节/)

      const ch1Abs = seedFile("wiki/chapters/prologue.md", "序章正文")
      const fromListChaptersDefaultRead = await resolveGateTargetText(
        { chapterNumber: 1 },
        PROJECT,
        "gate.test",
        {
          listChapters: async () => [{ name: "prologue.md", path: ch1Abs }],
        },
      )
      expect(fromListChaptersDefaultRead).toEqual({
        text: "序章正文",
        source: "chapter",
        chapterNumber: 1,
      })

      const fromListChaptersWithNum = await resolveGateTargetText(
        { chapterNumber: 2 },
        PROJECT,
        "gate.test",
        {
          listChapters: async () => [
            { name: "第1章.md", path: `${PROJECT}/wiki/chapters/第1章.md`, number: 1 },
            { name: "第2章.md", path: `${PROJECT}/wiki/chapters/第2章.md`, number: 2 },
          ],
          readFileText: async () => "自定义读取的第二章",
        },
      )
      expect(fromListChaptersWithNum).toEqual({
        text: "自定义读取的第二章",
        source: "chapter",
        chapterNumber: 2,
      })

      // 无 listChapters -> findChapterFileByNumber 未找到
      await expect(
        resolveGateTargetText({ chapterNumber: 99 }, PROJECT, "gate.test"),
      ).rejects.toThrow(/CHAPTER_NOT_FOUND/)

      // 植入虚拟目录使 findChapterFileByNumber 命中
      invalidateChapterCache()
      const ch3Abs = seedFile("wiki/chapters/第3章.md", "---\nchapter_number: 3\n---\n第三章正文")
      virtualDirs.set(norm(`${PROJECT}/wiki/chapters`), [
        { name: "第3章.md", path: ch3Abs, is_dir: false },
      ])
      const fromDiskChapter = await resolveGateTargetText({ chapterNumber: 3 }, PROJECT, "gate.test")
      expect(fromDiskChapter.source).toBe("chapter")
      expect(fromDiskChapter.chapterNumber).toBe(3)
      expect(fromDiskChapter.text).toContain("第三章正文")
    })

    it("parseIncomingCanonicalTerm 覆盖默认字段、非法输入、同义过滤与可选元数据", () => {
      expect(() => parseIncomingCanonicalTerm(null, 0, "t")).toThrow(/必须是对象/)
      expect(() => parseIncomingCanonicalTerm([], 0, "t")).toThrow(/必须是对象/)
      expect(() => parseIncomingCanonicalTerm({}, 0, "t")).toThrow(/canonical.*不能为空/)
      expect(() =>
        parseIncomingCanonicalTerm({ canonical: "禁军", category: "invalid_cat" }, 1, "t"),
      ).toThrow(/terms\[1\]\.category/)

      // 省略 id / category / forbiddenVariants / exemptContexts / verbatimPhrase / note
      const minimal = parseIncomingCanonicalTerm({ canonical: "宣政殿" }, 2, "t")
      expect(minimal).toEqual({
        id: "term_3",
        category: "proper_noun",
        canonical: "宣政殿",
        forbiddenVariants: [],
      })
      expect("exemptContexts" in minimal).toBe(false)
      expect("verbatimPhrase" in minimal).toBe(false)
      expect("note" in minimal).toBe(false)

      // 完整字段 + forbiddenVariants 自动剔除与 canonical 相同项 + 空 exemptContexts 不挂载
      const fullWithEmptyExempt = parseIncomingCanonicalTerm(
        {
          id: "term_custom",
          category: "oath_contract",
          canonical: "奉天承运",
          forbiddenVariants: ["奉天承运", "奉天成运"],
          exemptContexts: [],
          verbatimPhrase: "奉天承运\n皇帝诏曰",
          note: "第一行说明\n第二行说明",
        },
        0,
        "t",
      )
      expect(fullWithEmptyExempt).toEqual({
        id: "term_custom",
        category: "oath_contract",
        canonical: "奉天承运",
        forbiddenVariants: ["奉天成运"],
        verbatimPhrase: "奉天承运\n皇帝诏曰",
        note: "第一行说明\n第二行说明",
      })
      expect("exemptContexts" in fullWithEmptyExempt).toBe(false)

      // 非空 exemptContexts 正常保留
      const withExempt = parseIncomingCanonicalTerm(
        {
          canonical: "钦差大臣",
          exemptContexts: ["戏谑台词"],
        },
        0,
        "t",
      )
      expect(withExempt.exemptContexts).toEqual(["戏谑台词"])
    })

    it("parseRefactorOperation 覆盖 insert / split / merge / renumber 全合法与非法路径", () => {
      // 非法 kind
      expect(() => parseRefactorOperation({}, "ops.refactor_plan")).toThrow(/operation\.kind/)
      expect(() =>
        parseRefactorOperation({ operation: { kind: "delete" } }, "ops.refactor_plan"),
      ).toThrow(/operation\.kind/)

      // insert（扁平 & 嵌套）
      expect(() => parseRefactorOperation({ kind: "insert" }, "ops.refactor_plan")).toThrow(/atChapter/)
      expect(parseRefactorOperation({ kind: "insert", atChapter: 3 }, "ops.refactor_plan")).toEqual({
        kind: "insert",
        atChapter: 3,
      })
      expect(
        parseRefactorOperation({ operation: { kind: "insert", atChapter: 3, count: 2 } }, "ops.refactor_plan"),
      ).toEqual({ kind: "insert", atChapter: 3, count: 2 })

      // split
      expect(() => parseRefactorOperation({ kind: "split" }, "ops.refactor_plan")).toThrow(/targetChapter/)
      expect(parseRefactorOperation({ kind: "split", targetChapter: 4 }, "ops.refactor_plan")).toEqual({
        kind: "split",
        targetChapter: 4,
      })
      expect(
        parseRefactorOperation({ kind: "split", targetChapter: 4, parts: 3 }, "ops.refactor_plan"),
      ).toEqual({ kind: "split", targetChapter: 4, parts: 3 })
      expect(() =>
        parseRefactorOperation({ kind: "split", targetChapter: 4, parts: 1 }, "ops.refactor_plan"),
      ).toThrow(/parts/)

      // merge
      expect(() => parseRefactorOperation({ kind: "merge", sourceChapters: [1] }, "ops.refactor_plan")).toThrow(
        /至少 2 个/,
      )
      expect(() =>
        parseRefactorOperation({ kind: "merge", sourceChapters: "1,2" }, "ops.refactor_plan"),
      ).toThrow(/至少 2 个/)
      expect(() =>
        parseRefactorOperation({ kind: "merge", sourceChapters: [1, 0] }, "ops.refactor_plan"),
      ).toThrow(/sourceChapters\[1\]/)
      expect(() =>
        parseRefactorOperation({ kind: "merge", sourceChapters: [1, 2.5] }, "ops.refactor_plan"),
      ).toThrow(/sourceChapters\[1\]/)
      expect(() =>
        parseRefactorOperation({ kind: "merge", sourceChapters: [1, 100_001] }, "ops.refactor_plan"),
      ).toThrow(/sourceChapters\[1\]/)
      expect(
        parseRefactorOperation({ kind: "merge", sourceChapters: [2, 3] }, "ops.refactor_plan"),
      ).toEqual({ kind: "merge", sourceChapters: [2, 3] })
      expect(
        parseRefactorOperation({ kind: "merge", sourceChapters: [2, 3], targetChapter: 2 }, "ops.refactor_plan"),
      ).toEqual({ kind: "merge", sourceChapters: [2, 3], targetChapter: 2 })

      // renumber
      expect(parseRefactorOperation({ kind: "renumber" }, "ops.refactor_plan")).toEqual({
        kind: "renumber",
      })
      expect(
        parseRefactorOperation(
          { kind: "renumber", startChapter: 5, explicitMapping: { "2": 10, "3": 11 } },
          "ops.refactor_plan",
        ),
      ).toEqual({
        kind: "renumber",
        startChapter: 5,
        explicitMapping: { 2: 10, 3: 11 },
      })
      expect(() =>
        parseRefactorOperation({ kind: "renumber", explicitMapping: [] }, "ops.refactor_plan"),
      ).toThrow(/章号映射对象/)
      expect(() =>
        parseRefactorOperation({ kind: "renumber", explicitMapping: { "0": 1 } }, "ops.refactor_plan"),
      ).toThrow(/必须是正整数/)
      expect(() =>
        parseRefactorOperation({ kind: "renumber", explicitMapping: { "01": 1 } }, "ops.refactor_plan"),
      ).toThrow(/必须是正整数/)
      expect(() =>
        parseRefactorOperation({ kind: "renumber", explicitMapping: { abc: 1 } }, "ops.refactor_plan"),
      ).toThrow(/必须是正整数/)
      expect(() =>
        parseRefactorOperation({ kind: "renumber", explicitMapping: { "2": 0 } }, "ops.refactor_plan"),
      ).toThrow(/explicitMapping\[2\]/)
      expect(() =>
        parseRefactorOperation({ kind: "renumber", explicitMapping: { "2": 100_001 } }, "ops.refactor_plan"),
      ).toThrow(/explicitMapping\[2\]/)
      expect(() =>
        parseRefactorOperation({ kind: "renumber", explicitMapping: { "2": "3" } }, "ops.refactor_plan"),
      ).toThrow(/explicitMapping\[2\]/)
    })
  })

  // ────────────────────────────────────────────────────────────────
  // 3. w4-exposure-helpers.ts loadCockpitProjectInputs 全采集与降级分支
  // ────────────────────────────────────────────────────────────────
  describe("3. w4-exposure-helpers loadCockpitProjectInputs 全采集与降级路径", () => {
    it("大纲/草稿加载异常与非 ENOENT 目录错误均优雅降级并记录 warn", async () => {
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined)
      virtualReadErrors.set(
        norm(`${PROJECT}/.novel/outline-model.json`),
        new Error("EACCES: outline read denied"),
      )
      virtualFileExistsErrors.set(
        norm(`${PROJECT}/.qm-drafts`),
        new Error("EACCES: drafts stat denied"),
      )
      virtualDirErrors.set(
        norm(`${PROJECT}/QM/chapters`),
        new Error("EACCES: chapters dir denied"),
      )

      const loaded = await loadCockpitProjectInputs(PROJECT, 3000)
      expect(loaded.volumes).toEqual([])
      expect(loaded.drafts).toEqual([])
      expect(loaded.chapters).toEqual([])
      expect(warnSpy).toHaveBeenCalledTimes(3)
    })

    it("全面覆盖多卷大纲、嵌套章节目录、过滤草稿文件名、BOM/元信息回退、mtime 异常、跨目录去重与多草稿竞态归并", async () => {
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined)
      const nowMs = Date.parse("2026-09-12T12:00:00.000Z")

      // 1) 多卷大纲：第 1 卷有空 title 回退 `第1卷` 且含合法章号；第 2 卷章节列表为空（无 startChapter/endChapter）
      seedFile(
        ".novel/outline-model.json",
        JSON.stringify({
          schemaVersion: 2,
          updatedAt: "2026-09-01T00:00:00.000Z",
          volumes: [
            {
              number: 1,
              title: "",
              arc: "起势",
              chapters: [
                { id: "v01c002", volume: 1, chapter: 2, title: "二", pov: "甲", arc: "a", entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "g", scenes: [], emotion: "" }, updatedAt: "2026-09-01" },
                { id: "v01c001", volume: 1, chapter: 1, title: "一", pov: "甲", arc: "a", entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "g", scenes: [], emotion: "" }, updatedAt: "2026-09-01" },
              ],
            },
            {
              number: 2,
              title: "第二卷 蓄势",
              arc: "蓄势",
              chapters: [],
            },
            {
              number: 3,
              title: "第三卷 终局",
              arc: "终局",
              chapters: [
                { id: "v03c005", volume: 3, chapter: 5, title: "五", pov: "甲", arc: "c", entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "g", scenes: [], emotion: "" }, updatedAt: "2026-09-01" },
              ],
            },
          ],
        }),
      )

      // 2) QM/chapters 含嵌套子目录（带 children 与无 children）、非 .md 文件、draft/.tmp 临时文件、
      //    BOM + 合法 frontmatter、无 frontmatter 回退文件名、无章号跳过、不可读文件、mtime 异常/0
      const ch1Path = seedFile(
        "QM/chapters/vol1/第1章.md",
        "\uFEFF---\nchapter_number: 1\ntitle: 首章开局\n---\n甲乙丙丁",
        nowMs - 5000,
      )
      const ch2Path = seedFile("QM/chapters/vol1/第2章_风起.md", "纯正文无头信息", 0)
      const noNumPath = seedFile("QM/chapters/vol1/序言.md", "没有章号的序言")
      const brokenPath = norm(`${PROJECT}/QM/chapters/vol1/第4章.md`)
      virtualReadErrors.set(brokenPath, new Error("EIO: disk sector error"))
      virtualMtimeErrors.set(ch1Path, new Error("EPERM: mtime failed"))

      virtualDirs.set(norm(`${PROJECT}/QM/chapters`), [
        { name: "empty_dir", path: `${PROJECT}/QM/chapters/empty_dir`, is_dir: true },
        {
          name: "vol1",
          path: `${PROJECT}/QM/chapters/vol1`,
          is_dir: true,
          children: [
            { name: "notes.txt", path: `${PROJECT}/QM/chapters/vol1/notes.txt`, is_dir: false },
            { name: "ch01-draft.md", path: `${PROJECT}/QM/chapters/vol1/ch01-draft.md`, is_dir: false },
            { name: "ch01.tmp", path: `${PROJECT}/QM/chapters/vol1/ch01.tmp`, is_dir: false },
            { name: "第1章.md", path: ch1Path, is_dir: false },
            { name: "第2章_风起.md", path: ch2Path, is_dir: false },
            { name: "序言.md", path: noNumPath, is_dir: false },
            { name: "第4章.md", path: brokenPath, is_dir: false },
          ],
        },
      ])

      // 3) wiki/chapters 包含重复第 1 章（应被去重跳过）与第 3 章（不在大纲卷内，回退 volumeNumber=1）
      const dupCh1 = seedFile("wiki/chapters/第1章.md", "重复的第1章")
      const ch3Path = seedFile("wiki/chapters/第3章.md", "第三章正文内容", nowMs - 1000)
      virtualDirs.set(norm(`${PROJECT}/wiki/chapters`), [
        { name: "第1章.md", path: dupCh1, is_dir: false },
        { name: "第3章.md", path: ch3Path, is_dir: false },
      ])

      // 4) 草稿集合覆盖：
      //    - 无章号草稿（仅进 drafts 不进 unpromoted）
      //    - 与正式章第 1 章冲突（跳过 unpromoted）
      //    - status=accepted（跳过 unpromoted）
      //    - 第 5 章两份草稿（先新后旧 -> 旧草稿不覆盖新草稿；gate passed -> buffered；属于第 3 卷）
      //    - 第 6 章两份草稿（先旧后新 -> 新草稿覆盖旧草稿；无 gate -> draft；不在大纲卷内回退卷 1）
      const ch5BodyNew = "戊".repeat(20)
      const ch5Sha = await computeCheckpointDigest(JSON.stringify(["第5章 终局新", ch5BodyNew]))
      const dNoNum = seedFile(
        ".qm-drafts/draft_misc.md",
        `---\ndraft_id: draft_misc\nchapter_name: 番外设定\nstatus: draft\ncreated_at: ${nowMs - 4000}\n---\n\n设定文本`,
      )
      const dConflict = seedFile(
        ".qm-drafts/draft_ch1.md",
        `---\ndraft_id: draft_ch1\nchapter_name: 第1章 冲突\nstatus: draft\ncreated_at: ${nowMs - 3000}\n---\n\n冲突正文`,
      )
      const dSaved = seedFile(
        ".qm-drafts/draft_ch7.md",
        `---\ndraft_id: draft_ch7\nchapter_name: 第7章 已收\nstatus: saved\ncreated_at: ${nowMs - 3000}\n---\n\n已收正文`,
      )
      const dCh5New = seedFile(
        ".qm-drafts/draft_ch5_a.md",
        `---\ndraft_id: draft_ch5_a\nchapter_name: 第5章 终局新\nstatus: confirming\ncreated_at: ${nowMs - 1000}\nadoption_gate: passed\nreviewed_body_sha256: ${ch5Sha}\n---\n\n${ch5BodyNew}`,
      )
      const dCh5Old = seedFile(
        ".qm-drafts/draft_ch5_b.md",
        `---\ndraft_id: draft_ch5_b\nchapter_name: 第5章 终局旧\nstatus: draft\ncreated_at: ${nowMs - 5000}\n---\n\n旧版短文本`,
      )
      const dCh6Old = seedFile(
        ".qm-drafts/draft_ch6_a.md",
        `---\ndraft_id: draft_ch6_a\nchapter_name: 第6章 旧\nstatus: saving\ncreated_at: ${nowMs - 6000}\n---\n\n旧六`,
      )
      const dCh6New = seedFile(
        ".qm-drafts/draft_ch6_b.md",
        `---\ndraft_id: draft_ch6_b\nchapter_name: 第6章 新\nstatus: draft\ncreated_at: ${nowMs - 2000}\n---\n\n新版第六章`,
      )
      virtualDirs.set(norm(`${PROJECT}/.qm-drafts`), [
        { name: "draft_misc.md", path: dNoNum, is_dir: false },
        { name: "draft_ch1.md", path: dConflict, is_dir: false },
        { name: "draft_ch7.md", path: dSaved, is_dir: false },
        { name: "draft_ch5_a.md", path: dCh5New, is_dir: false },
        { name: "draft_ch5_b.md", path: dCh5Old, is_dir: false },
        { name: "draft_ch6_a.md", path: dCh6Old, is_dir: false },
        { name: "draft_ch6_b.md", path: dCh6New, is_dir: false },
      ])

      const loaded = await loadCockpitProjectInputs(PROJECT, 2500)

      // 卷目标验证
      expect(loaded.volumes).toHaveLength(3)
      expect(loaded.volumes[0]).toEqual({
        volumeNumber: 1,
        title: "第1卷",
        targetWords: 5000,
        plannedChapters: 2,
        startChapter: 1,
        endChapter: 2,
      })
      expect(loaded.volumes[1]).toEqual({
        volumeNumber: 2,
        title: "第二卷 蓄势",
        targetWords: 2500,
        plannedChapters: 1,
      })
      expect(loaded.volumes[2]?.startChapter).toBe(5)

      // 正式章 + 未转正草稿合并排序结果验证
      expect(loaded.chapters.map((c) => c.chapterNumber)).toEqual([1, 2, 3, 5, 6])
      const c1 = loaded.chapters[0]!
      expect(c1.title).toBe("首章开局")
      expect(c1.words).toBe(4)
      expect("mtimeMs" in c1).toBe(false) // mtime 异常降级

      const c2 = loaded.chapters[1]!
      expect(c2.title).toBe("第2章_风起") // 回退去扩展名文件名
      expect("mtimeMs" in c2).toBe(false) // mtime=0 不写入

      const c3 = loaded.chapters[2]!
      expect(c3.volumeNumber).toBe(1) // 未匹配卷回退 1
      expect(c3.mtimeMs).toBe(nowMs - 1000)

      const c5 = loaded.chapters[3]!
      expect(c5.status).toBe("buffered")
      expect(c5.title).toBe("第5章 终局新")
      expect(c5.volumeNumber).toBe(3)

      const c6 = loaded.chapters[4]!
      expect(c6.status).toBe("draft")
      expect(c6.title).toBe("第6章 新")
      expect(c6.volumeNumber).toBe(1)

      // 草稿全量保留（含无章号草稿）
      expect(loaded.drafts).toHaveLength(7)
      const miscDraft = loaded.drafts.find((d) => d.id === "draft_misc")
      expect(miscDraft).toBeDefined()
      expect("chapterNumber" in (miscDraft ?? {})).toBe(false)

      // mtime 异常 + 第4章读失败 -> 2 次 warn
      expect(warnSpy).toHaveBeenCalledTimes(2)
    })
  })

  // ────────────────────────────────────────────────────────────────
  // 4. w4-exposure-handlers.ts 9 大引擎全分支补齐
  // ────────────────────────────────────────────────────────────────
  describe("4. w4-exposure-handlers 9 大引擎参数与边界分支", () => {
    it("1) audit.review_ledger_heatmap 覆盖 caliber 数组/非法项、baselineCaliber、chapterRange/startChapter/endChapter 全组合", async () => {
      seedFile(
        ".novel/review-ledger.json",
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: "2026-09-05T12:00:00.000Z",
          entries: [
            makeStubLedgerEntry(
              {
                chapterNumber: 3,
                draftId: "d3",
                bodySha256: "1".repeat(64),
                writerModel: "claude-sonnet-4",
                reviewerModel: "gemini-2.5-pro",
                reviewCaliber: "cold_blind_hetero",
                dimensions: { thrill: 8.2 },
                overallScore: 8.2,
                p0Count: 0,
                p1Count: 0,
                verdict: "pass",
                campaignId: "c1",
              },
              1,
            ),
            makeStubLedgerEntry(
              {
                chapterNumber: 6,
                draftId: "d6",
                bodySha256: "2".repeat(64),
                writerModel: "claude-sonnet-4",
                reviewerModel: "gpt-5",
                reviewCaliber: "chief_editor",
                dimensions: { thrill: 9.1 },
                overallScore: 9.1,
                p0Count: 0,
                p1Count: 0,
                verdict: "pass",
                campaignId: "c1",
              },
              2,
            ),
          ],
        }),
      )

      // 全缺省
      const base = await handleAuditReviewLedgerHeatmap({}, PROJECT)
      expect(base.ok).toBe(true)
      expect(base.totalLedgerEntries).toBe(2)

      // 数组 caliber + baselineCaliber + lowScoreThreshold + chapterRange（含 start/end 与 from/to）
      const fullOpts = await handleAuditReviewLedgerHeatmap(
        {
          caliber: ["cold_blind_hetero", "chief_editor"],
          baselineCaliber: "chief_editor",
          lowScoreThreshold: 8.5,
          topLowCount: 10,
          campaignId: "c1",
          chapterRange: { start: 1, end: 10 },
        },
        PROJECT,
      )
      expect(fullOpts.ok).toBe(true)
      expect(fullOpts.totalMatchedEntries).toBe(2)

      // chapterRange 空对象 / 仅 start / 仅 end / from+to / fromChapter+toChapter
      const emptyRange = await handleAuditReviewLedgerHeatmap({ chapterRange: {} }, PROJECT)
      expect(emptyRange.totalMatchedEntries).toBe(2)
      const startOnly = await handleAuditReviewLedgerHeatmap({ chapterRange: { start: 5 } }, PROJECT)
      expect(startOnly.totalMatchedEntries).toBe(1)
      const endOnly = await handleAuditReviewLedgerHeatmap({ chapterRange: { end: 4 } }, PROJECT)
      expect(endOnly.totalMatchedEntries).toBe(1)
      const fromTo = await handleAuditReviewLedgerHeatmap({ chapterRange: { from: 1, to: 10 } }, PROJECT)
      expect(fromTo.totalMatchedEntries).toBe(2)
      const fromToCh = await handleAuditReviewLedgerHeatmap(
        { chapterRange: { fromChapter: 1, toChapter: 10 } },
        PROJECT,
      )
      expect(fromToCh.totalMatchedEntries).toBe(2)

      // startChapter / endChapter 扁平参数
      const flatRange = await handleAuditReviewLedgerHeatmap(
        { startChapter: 3, endChapter: 6 },
        PROJECT,
      )
      expect(flatRange.totalMatchedEntries).toBe(2)
      const flatStartOnly = await handleAuditReviewLedgerHeatmap({ startChapter: 6 }, PROJECT)
      expect(flatStartOnly.totalMatchedEntries).toBe(1)
      const flatEndOnly = await handleAuditReviewLedgerHeatmap({ endChapter: 3 }, PROJECT)
      expect(flatEndOnly.totalMatchedEntries).toBe(1)

      // 各类非法参数
      await expect(handleAuditReviewLedgerHeatmap({}, "")).rejects.toThrow(/需要已打开的项目/)
      await expect(
        handleAuditReviewLedgerHeatmap({ caliber: "invalid" }, PROJECT),
      ).rejects.toThrow(/合法口径字符串或数组/)
      await expect(
        handleAuditReviewLedgerHeatmap({ caliber: 99 }, PROJECT),
      ).rejects.toThrow(/合法口径字符串或数组/)
      await expect(
        handleAuditReviewLedgerHeatmap({ caliber: ["self_check", "bad"] }, PROJECT),
      ).rejects.toThrow(/`caliber\[1\]` 非法/)
      await expect(
        handleAuditReviewLedgerHeatmap({ baselineCaliber: "bad" }, PROJECT),
      ).rejects.toThrow(/`baselineCaliber` 非法/)
      await expect(
        handleAuditReviewLedgerHeatmap({ chapterRange: "1-5" }, PROJECT),
      ).rejects.toThrow(/chapterRange.*必须是对象/)
      await expect(
        handleAuditReviewLedgerHeatmap({ chapterRange: { start: 10, end: 2 } }, PROJECT),
      ).rejects.toThrow(/`chapterRange\.start` 不能大于 `chapterRange\.end`/)
      await expect(
        handleAuditReviewLedgerHeatmap({ chapterRange: { from: 10, to: 2 } }, PROJECT),
      ).rejects.toThrow(/`chapterRange\.from` 不能大于 `chapterRange\.to`/)
      await expect(
        handleAuditReviewLedgerHeatmap({ startChapter: 8, endChapter: 2 }, PROJECT),
      ).rejects.toThrow(/startChapter.*不能大于.*endChapter/)
    })

    it("2 & 3) rules.get_canonical_terms / upsert_canonical_terms 覆盖全部过滤分支、覆盖规则与参数异常", async () => {
      await handleRulesUpsertCanonicalTerms(
        {
          mode: "replace",
          terms: [
            {
              id: "id_alpha",
              category: "official_title",
              canonical: "礼部尚书",
              forbiddenVariants: ["里部尚书"],
              verbatimPhrase: "执掌礼乐典章",
              note: "六部正二品",
            },
            {
              id: "id_beta",
              category: "proper_noun",
              canonical: "白玉京",
              forbiddenVariants: [],
            },
          ],
        },
        PROJECT,
      )

      // 无过滤返回全部
      const all = await handleRulesGetCanonicalTerms({}, PROJECT)
      expect(all.filteredCount).toBe(2)

      // keyword 分别命中 id / canonical / forbiddenVariants / verbatimPhrase / note / 全部不命中
      expect((await handleRulesGetCanonicalTerms({ keyword: "id_alpha" }, PROJECT)).filteredCount).toBe(1)
      expect((await handleRulesGetCanonicalTerms({ keyword: "白玉京" }, PROJECT)).filteredCount).toBe(1)
      expect((await handleRulesGetCanonicalTerms({ keyword: "里部" }, PROJECT)).filteredCount).toBe(1)
      expect((await handleRulesGetCanonicalTerms({ keyword: "礼乐典章" }, PROJECT)).filteredCount).toBe(1)
      expect((await handleRulesGetCanonicalTerms({ keyword: "正二品" }, PROJECT)).filteredCount).toBe(1)
      expect((await handleRulesGetCanonicalTerms({ keyword: "完全不存在" }, PROJECT)).filteredCount).toBe(0)

      // category + keyword 联合过滤（包含 category 不匹配早退）
      const combo = await handleRulesGetCanonicalTerms(
        { category: "official_title", keyword: "白玉京" },
        PROJECT,
      )
      expect(combo.filteredCount).toBe(0)

      // merge 按 id 覆盖 + 按 canonical 覆盖（不同 id）+ 新增
      const merged = await handleRulesUpsertCanonicalTerms(
        {
          mode: "merge",
          terms: [
            {
              id: "id_alpha",
              category: "official_title",
              canonical: "礼部尚书（修订）",
              forbiddenVariants: ["里部尚书"],
            },
            {
              id: "id_beta_new",
              category: "proper_noun",
              canonical: "白玉京",
              forbiddenVariants: ["白玉精"],
            },
          ],
        },
        PROJECT,
      )
      expect(merged.currentCount).toBe(2)
      const mergedTerms = merged.terms as Array<{ id: string; canonical: string }>
      expect(mergedTerms.some((t) => t.id === "id_beta_new" && t.canonical === "白玉京")).toBe(true)

      // 仅 deleteIds 删除（不传 terms）
      const onlyDelete = await handleRulesUpsertCanonicalTerms(
        { deleteIds: ["id_alpha"] },
        PROJECT,
      )
      expect(onlyDelete.deletedCount).toBe(1)
      expect(onlyDelete.currentCount).toBe(1)

      // replace + terms + deleteIds（过滤掉待删的 incoming term）
      const replaceFiltered = await handleRulesUpsertCanonicalTerms(
        {
          mode: "replace",
          deleteIds: ["id_drop"],
          terms: [
            { id: "id_drop", canonical: "丢弃词" },
            { id: "id_keep", canonical: "保留词" },
          ],
        },
        PROJECT,
      )
      expect(replaceFiltered.currentCount).toBe(1)
      expect((replaceFiltered.terms as Array<{ id: string }>)[0]?.id).toBe("id_keep")

      // 仅 mode: "replace" 清空全部（不传 terms）
      const cleared = await handleRulesUpsertCanonicalTerms({ mode: "replace" }, PROJECT)
      expect(cleared.currentCount).toBe(0)
      expect(cleared.deletedCount).toBe(1)

      // 参数异常
      await expect(
        handleRulesGetCanonicalTerms({ category: "invalid_cat" }, PROJECT),
      ).rejects.toThrow(/category/)
      await expect(
        handleRulesUpsertCanonicalTerms({}, PROJECT),
      ).rejects.toThrow(/至少须提供/)
      await expect(
        handleRulesUpsertCanonicalTerms({ mode: "append", terms: [] }, PROJECT),
      ).rejects.toThrow(/merge.*replace/)
      await expect(
        handleRulesUpsertCanonicalTerms({ terms: "not-array" }, PROJECT),
      ).rejects.toThrow(/词条数组/)
    })

    it("4) gate.check_social_address 覆盖显式 rules 校验、无规则文件、context、alias 与 enabled 开关", async () => {
      const sampleText = "林砚看着谢长老笑道：“老谢，慢走。”"

      // 无规则文件 -> rulesLoaded=false, ruleCount=0
      const noRules = await handleGateCheckSocialAddress({ text: sampleText }, PROJECT)
      expect(noRules.ok).toBe(true)
      expect(noRules.rulesLoaded).toBe(false)
      expect(noRules.ruleCount).toBe(0)
      expect("draftId" in noRules).toBe(false)
      expect("chapterNumber" in noRules).toBe(false)

      // 显式 rules 合法 + context="private" + knownCharacters + entityAliases + enabled=false
      const explicitDisabled = await handleGateCheckSocialAddress(
        {
          text: sampleText,
          context: "private",
          knownCharacters: ["林砚", "谢长老"],
          entityAliases: { 林砚: ["砚儿"] },
          enabled: false,
          rules: [
            {
              id: "r1",
              speaker: "林砚",
              addressee: "谢长老",
              context: "private",
              allowedTerms: ["谢前辈"],
              forbiddenTerms: ["老谢"],
              severity: "P0",
            },
          ],
        },
        PROJECT,
      )
      expect(explicitDisabled.rulesLoaded).toBe(true)
      expect(explicitDisabled.ruleCount).toBe(1)
      expect(explicitDisabled.verdict).toBe("pass")

      // 显式 rules + context="public" + enabled=true -> 触发拦截
      const explicitPublic = await handleGateCheckSocialAddress(
        {
          text: sampleText,
          context: "public",
          enabled: true,
          rules: [
            {
              id: "r2",
              speaker: "林砚",
              addressee: "谢长老",
              context: "public",
              allowedTerms: ["谢长老"],
              forbiddenTerms: ["老谢"],
              severity: "P0",
            },
          ],
        },
        PROJECT,
      )
      expect(explicitPublic.verdict).toBe("fail")

      // context="any" 视为不过滤（覆盖 defaultContext）
      const explicitAny = await handleGateCheckSocialAddress(
        {
          text: sampleText,
          context: "any",
          rules: [
            {
              id: "r_any",
              speaker: "林砚",
              addressee: "谢长老",
              context: "public",
              allowedTerms: ["谢长老"],
              forbiddenTerms: ["老谢"],
              severity: "P0",
            },
          ],
        },
        PROJECT,
      )
      expect(explicitAny.ok).toBe(true)

      // 经 draftId + 合法磁盘规则文件（含 defaultContext）验证 draftId / chapterNumber 透传
      seedFile(
        ".novel/social-address-rules.json",
        JSON.stringify({
          version: 1,
          defaultContext: "public",
          rules: [
            {
              id: "r_disk",
              speaker: "林砚",
              addressee: "谢长老",
              context: "public",
              allowedTerms: ["谢长老"],
              forbiddenTerms: ["老谢"],
              severity: "P0",
            },
          ],
        }),
      )
      const byDraft = await handleGateCheckSocialAddress(
        { draftId: "draft_addr_cov" },
        PROJECT,
        {
          readDraft: async () =>
            makeDraft({ id: "draft_addr_cov", chapterName: "第5章", content: sampleText }),
        },
      )
      expect(byDraft.source).toBe("draft")
      expect(byDraft.draftId).toBe("draft_addr_cov")
      expect(byDraft.chapterNumber).toBe(5)
      expect(byDraft.verdict).toBe("fail")

      // 参数异常：rules 非数组 / rules 元素缺字段 / context 非法
      await expect(
        handleGateCheckSocialAddress({ text: sampleText, rules: {} }, PROJECT),
      ).rejects.toThrow(/规则数组/)
      await expect(
        handleGateCheckSocialAddress({ text: sampleText, rules: [{ speaker: "林砚" }] }, PROJECT),
      ).rejects.toThrow(/rules\[0\]/)
      await expect(
        handleGateCheckSocialAddress({ text: sampleText, context: "secret" }, PROJECT),
      ).rejects.toThrow(/public.*private.*any/)

      // 损坏的规则文件触发 Fail-Closed
      seedFile(".novel/social-address-rules.json", "{invalid-json")
      await expect(
        handleGateCheckSocialAddress({ text: sampleText }, PROJECT),
      ).rejects.toThrow(/SOCIAL_ADDRESS_RULES_LOAD_FAILED/)
    })

    it("5) gate.check_zh_proofread 覆盖 eraPack 数组/非法项、enableRules 数组校验、自定义禁词/规范名与 chapterNumber 来源", async () => {
      const chPath = seedFile(
        "wiki/chapters/第1章.md",
        "林砚拿着手机看了一眼，又望见林燕站在门外，顺口说了句禁词样本。",
      )
      const res = await handleGateCheckZhProofread(
        {
          chapterNumber: 1,
          eraPack: ["gufeng", "xianxia"],
          enableRules: ["era_forbidden", "homophone_canon"],
          customForbiddenWords: ["禁词样本"],
          canonNames: ["林砚"],
        },
        PROJECT,
        {
          listChapters: async () => [{ name: "第1章.md", path: chPath, number: 1 }],
        },
      )
      expect(res.ok).toBe(true)
      expect(res.source).toBe("chapter")
      expect(res.chapterNumber).toBe(1)
      expect("draftId" in res).toBe(false)

      // 缺省选项
      const plain = await handleGateCheckZhProofread({ text: "秋风吹过青瓦。" }, PROJECT)
      expect(plain.ok).toBe(true)
      expect(plain.source).toBe("text")

      // draftId 来源 + 单值 eraPack
      const byDraft = await handleGateCheckZhProofread(
        { draftId: "draft_pr_cov", eraPack: "gufeng" },
        PROJECT,
        {
          readDraft: async () =>
            makeDraft({ id: "draft_pr_cov", chapterName: "第6章", content: "他掏出手机[待补]。" }),
        },
      )
      expect(byDraft.source).toBe("draft")
      expect(byDraft.draftId).toBe("draft_pr_cov")
      expect(byDraft.chapterNumber).toBe(6)

      // 参数异常
      await expect(
        handleGateCheckZhProofread({ text: "测试", eraPack: 123 }, PROJECT),
      ).rejects.toThrow(/eraPack/)
      await expect(
        handleGateCheckZhProofread({ text: "测试", eraPack: ["gufeng", "modern"] }, PROJECT),
      ).rejects.toThrow(/eraPack\[1\]/)
      await expect(
        handleGateCheckZhProofread({ text: "测试", enableRules: { punctuation: true } }, PROJECT),
      ).rejects.toThrow(/规则名字符串数组/)
      await expect(
        handleGateCheckZhProofread({ text: "测试", enableRules: ["bogus_rule"] }, PROJECT),
      ).rejects.toThrow(/未知规则键/)
    })

    it("6) review.cast_balance 覆盖自动发现主角、全参数透传、currentChapter 过滤与 windowSize 10/20/缺省", async () => {
      // 空项目（discoveredProtagonists 为空，显式 protagonists 未传 -> sharedProtagonists 为 {}）
      const emptyRes = await handleReviewCastBalance({}, PROJECT)
      expect(emptyRes.ok).toBe(true)
      expect(emptyRes.loadedChapterCount).toBe(0)
      expect(emptyRes.discoveredProtagonists).toEqual([])

      // 填充章节并传全量可选参数
      const files: FileNode[] = []
      for (let i = 1; i <= 5; i += 1) {
        const p = seedFile(
          `wiki/chapters/第${i}章.md`,
          `---\nchapter_number: ${i}\npov: 林砚\n---\n林砚与阿砚商议对策，顾青在旁听着。`,
        )
        files.push({ name: `第${i}章.md`, path: p, is_dir: false })
      }
      virtualDirs.set(norm(`${PROJECT}/wiki/chapters`), files)

      const fullRes = await handleReviewCastBalance(
        {
          maxChapters: 10,
          windowSize: 10,
          currentChapter: 3,
          supportingCast: ["顾青"],
          entityAliases: { 林砚: ["阿砚"] },
          minProtagonistAppearanceRate: 0.5,
          minProtagonistShare: 0.2,
          maxProtagonistShare: 0.9,
          maxProtagonistGapStreak: 3,
          coldBenchThreshold: 3,
          severeThresholdChapters: 6,
          includeProtagonists: true,
        },
        PROJECT,
      )
      expect(fullRes.ok).toBe(true)
      expect(fullRes.loadedChapterCount).toBe(3)
      expect(fullRes.currentChapter).toBe(3)

      const win20 = await handleReviewCastBalance(
        { windowSize: 20, protagonists: ["林砚"] },
        PROJECT,
      )
      expect(win20.ok).toBe(true)

      await expect(
        handleReviewCastBalance({ windowSize: 7 }, PROJECT),
      ).rejects.toThrow(/windowSize/)
    })

    it("7) canon.world_replay_diff 覆盖默认 headChapter、单边 from/to、includeFullSnapshots 与 dedupeCanonicalResources", async () => {
      seedFile(
        ".novel/character-states.json",
        JSON.stringify({
          lastUpdated: "2026-09-01T00:00:00.000Z",
          characters: [
            {
              name: "林砚",
              status: "存活",
              currentLocation: "京城",
              level: "金丹",
              equipment: ["长剑"],
              abilities: [],
              relationships: {},
              lastUpdatedChapter: 4,
              chapterSnapshots: {
                "1": { chapterNumber: 1, status: "存活", currentLocation: "青州", level: "炼气", equipment: [], abilities: [] },
                "4": { chapterNumber: 4, status: "存活", currentLocation: "京城", level: "金丹", equipment: ["长剑"], abilities: [] },
              },
            },
          ],
        }),
      )

      // 缺省快照（回退 headChapter）+ 显式 headChapter + dedupeCanonicalResources=false
      const snapDefault = await handleCanonWorldReplayDiff(
        { headChapter: 6, dedupeCanonicalResources: false },
        PROJECT,
      )
      expect(snapDefault.mode).toBe("snapshot")
      expect(snapDefault.asOfChapter).toBe(6)

      // 仅传 fromChapter（resolvedTo 回退 headChapter）+ includeFullSnapshots=true
      const diffFromOnly = await handleCanonWorldReplayDiff(
        { fromChapter: 1, includeFullSnapshots: true, dedupeCanonicalResources: true },
        PROJECT,
      )
      expect(diffFromOnly.mode).toBe("diff")
      expect(diffFromOnly.fromChapter).toBe(1)
      expect(diffFromOnly.toChapter).toBe(4)
      expect(diffFromOnly.fromSnapshot).toBeDefined()
      expect(diffFromOnly.toSnapshot).toBeDefined()

      // 仅传 toChapter（resolvedFrom 回退 minChapter）+ includeFullSnapshots=false
      const diffToOnly = await handleCanonWorldReplayDiff(
        { toChapter: 4, includeFullSnapshots: false },
        PROJECT,
      )
      expect(diffToOnly.mode).toBe("diff")
      expect(diffToOnly.fromChapter).toBe(1)
      expect(diffToOnly.toChapter).toBe(4)
      expect("fromSnapshot" in diffToOnly).toBe(false)
      expect("toSnapshot" in diffToOnly).toBe(false)

      const snapExplicit = await handleCanonWorldReplayDiff({ asOfChapter: 1 }, PROJECT)
      expect(snapExplicit.mode).toBe("snapshot")
      expect(snapExplicit.asOfChapter).toBe(1)

      await expect(
        handleCanonWorldReplayDiff({ fromChapter: 5, toChapter: 2 }, PROJECT),
      ).rejects.toThrow(/不能大于/)
    })

    it("8) ops.production_cockpit 覆盖无大纲分卷、windowDays 14/30/缺省与全可选参数透传", async () => {
      const nowMs = Date.parse("2026-09-10T12:00:00.000Z")
      const p1 = seedFile("wiki/chapters/第1章.md", "甲".repeat(2000), nowMs - 86_400_000)
      virtualDirs.set(norm(`${PROJECT}/wiki/chapters`), [
        { name: "第1章.md", path: p1, is_dir: false },
      ])

      // 缺省参数（chapterTargetWords 走默认 3000，无大纲 volumes 为空）
      const minimal = await handleOpsProductionCockpit({}, PROJECT)
      expect(minimal.ok).toBe(true)
      expect(minimal.chapterCount).toBe(1)

      // 全参数透传（windowDays=14）
      const full14 = await handleOpsProductionCockpit(
        {
          dailyTargetWords: 3500,
          chapterTargetWords: 2800,
          windowDays: 14,
          warningThresholdDays: 5,
          criticalThresholdDays: 2,
          staleDraftDays: 10,
          nowMs,
          timeZoneOffsetMinutes: 480,
        },
        PROJECT,
      )
      expect(full14.ok).toBe(true)

      // 带大纲分卷（volumes.length > 0）+ windowDays=30
      seedFile(
        ".novel/outline-model.json",
        JSON.stringify({
          schemaVersion: 2,
          updatedAt: "2026-09-01T00:00:00.000Z",
          volumes: [
            {
              number: 1,
              title: "第一卷",
              arc: "起势",
              chapters: [
                { id: "v01c001", volume: 1, chapter: 1, title: "首章", pov: "林砚", arc: "起势", entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "开局", scenes: [], emotion: "" }, updatedAt: "2026-09-01" },
              ],
            },
          ],
        }),
      )
      const win30 = await handleOpsProductionCockpit({ windowDays: 30 }, PROJECT)
      expect(win30.ok).toBe(true)
      expect(win30.volumeCount).toBe(1)

      await expect(
        handleOpsProductionCockpit({ windowDays: 15 }, PROJECT),
      ).rejects.toThrow(/windowDays/)
    })

    it("9) ops.refactor_plan 覆盖 split / merge / renumber 操作路径", async () => {
      const ch1 = seedFile("wiki/chapters/第1章.md", "---\nchapter_number: 1\n---\n第一章铺垫。")
      const ch2 = seedFile("wiki/chapters/第2章.md", "---\nchapter_number: 2\n---\n承接第1章，引出第3章。")
      const ch3 = seedFile("wiki/chapters/第3章.md", "---\nchapter_number: 3\n---\n收束第2章。")
      virtualDirs.set(norm(PROJECT), [
        {
          name: "wiki",
          path: `${PROJECT}/wiki`,
          is_dir: true,
          children: [
            {
              name: "chapters",
              path: `${PROJECT}/wiki/chapters`,
              is_dir: true,
              children: [
                { name: "第1章.md", path: ch1, is_dir: false },
                { name: "第2章.md", path: ch2, is_dir: false },
                { name: "第3章.md", path: ch3, is_dir: false },
              ],
            },
          ],
        },
      ])

      const splitRes = await handleOpsRefactorPlan(
        { kind: "split", targetChapter: 2, parts: 2 },
        PROJECT,
      )
      expect(splitRes.ok).toBe(true)
      expect(splitRes.zeroLlm).toBe(true)

      const mergeRes = await handleOpsRefactorPlan(
        { operation: { kind: "merge", sourceChapters: [2, 3], targetChapter: 2 } },
        PROJECT,
      )
      expect(mergeRes.ok).toBe(true)

      const renumberRes = await handleOpsRefactorPlan(
        { operation: { kind: "renumber", startChapter: 1, explicitMapping: { "3": 5 } } },
        PROJECT,
      )
      expect(renumberRes.ok).toBe(true)
    })
  })
})
