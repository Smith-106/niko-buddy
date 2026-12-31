// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import { EMPTY_BOOK_RULES } from "@/lib/novel/canon"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import type { ChapterDraft, NovelSessionStatus } from "@/lib/novel/control-plane"
import { REVIEW_LEDGER_FILE, reviewLedgerFilePath } from "@/lib/novel/control-plane"
import type { FileNode } from "@/types/wiki"
import type { MechanicalGateCompactReport } from "./mechanical-gate"

const virtualFs = new Map<string, string>()
const virtualMtimes = new Map<string, number>()
const virtualDirs = new Map<string, FileNode[]>()

function norm(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "")
}

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: vi.fn(async (path: string) => {
      const key = norm(path)
      return virtualFs.has(key) || virtualDirs.has(key)
    }),
    readFile: vi.fn(async (path: string) => {
      const key = norm(path)
      if (!virtualFs.has(key)) {
        throw new Error(`ENOENT: no such file or directory, open '${key}'`)
      }
      return virtualFs.get(key)!
    }),
    readFileAsBase64: vi.fn(async (path: string) => {
      const key = norm(path)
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
      if (virtualDirs.has(key)) return virtualDirs.get(key)!
      throw new Error(`ENOENT: no such directory '${key}'`)
    }),
    getFileModifiedTime: vi.fn(async (path: string) => {
      const key = norm(path)
      return virtualMtimes.get(key) ?? Date.parse("2026-09-01T12:00:00.000Z")
    }),
  }
})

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
import { runDraftRecordReview, type DraftRecordReviewDeps } from "./draft-record-review-tool"

const PROJECT = "/books/w4-demo"

function makeCleanMechanicalReport(): MechanicalGateCompactReport {
  return {
    detailLevel: "compact",
    mechanicalOnly: true,
    semanticReviewCompleted: false,
    verdict: "mechanical_pass_pending_semantic",
    blockingGate: null,
    chapterNumber: 5,
    genre: null,
    bodySha256: "0".repeat(64),
    exclamationSplit: {
      narrationExclamations: 0,
      dialogueExclamations: 0,
      narrationChars: 100,
      dialogueChars: 0,
      narrationPerK: 0,
      dialoguePerK: 0,
      narrationExceeded: false,
      dialogueExceeded: false,
      warnings: [],
    },
    bodyStats: {
      rawChars: 100,
      bodyChars: 100,
      nonWhitespaceChars: 100,
      lineCount: 2,
      lengthSpec: { targetChars: 3000, minChars: 2000, draftMaxChars: 4200, maxOutputTokens: 6000 },
      lengthStatus: "ok",
    },
    summary: {
      verdict: "mechanical_pass_pending_semantic",
      blockingGate: null,
      p0ErrorCount: 0,
      p0WarningCount: 0,
      p1ErrorCount: 0,
      p1WarningCount: 0,
      p2Status: "pending",
      nextAction: "proceed_semantic_review",
    },
    issues: [],
    issuesTotalCount: 0,
    issuesFilteredCount: 0,
    issuesTruncated: false,
    issueCategorySummary: {},
    pinpointHits: [],
    pinpointTotalCount: 0,
    pinpointTruncated: false,
    metricsSummary: {
      slopPenalty: 0,
      slopClassification: "clean",
      cavityPatternPenalty: 0,
      humanizerCavityScore: 0,
      overCorrectionFlagCount: 0,
      repeatedActionCount: 0,
      chorusHitCount: 0,
      silentStretchCount: 0,
      statisticalWarningCount: 0,
      avoidWordHitCount: 0,
      bookRulesLoaded: false,
      bookRulesVerdict: "comply",
      bookRulesFindingCount: 0,
    },
    workflowHint: "ok",
    meta: { llmCalls: 0, diskWrites: 0, note: "mock" },
  }
}

const absentBookRules = async () => ({ loaded: false, rules: EMPTY_BOOK_RULES })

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

describe("W4 阶段 B：#213 异构审稿隔离 + review-ledger + D1/D2 9 引擎 MCP 暴露", () => {
  beforeEach(() => {
    virtualFs.clear()
    virtualMtimes.clear()
    virtualDirs.clear()
  })

  describe("1. draft.record_review 写审异构硬闸 + review-ledger 落盘 + audit.review_ledger_heatmap", () => {
    it("requireHeterogeneousModel=true 且同家族（claude vs claude）立即以 SAME_MODEL_FAMILY_SELF_REVIEW 阻断，不写 status.json 也不写账本", async () => {
      const draft = makeDraft()
      const sha = await computeCheckpointDigest(draft.content)
      const updateStatus = vi.fn(async () => null)

      await expect(
        runDraftRecordReview(
          PROJECT,
          {
            draftId: draft.id,
            expectedSha256: sha,
            gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
            overallScore: 9.2,
            writerModel: "claude-sonnet-4-5",
            reviewerModel: "anthropic/claude-opus-4-6",
            reviewCaliber: "cold_blind_hetero",
            requireHeterogeneousModel: true,
          },
          {
            listDrafts: async () => [draft],
            updateSessionStatus: updateStatus,
            runMechanicalGate: async () => makeCleanMechanicalReport(),
            loadBookRules: absentBookRules,
          },
        ),
      ).rejects.toThrow(/SAME_MODEL_FAMILY_SELF_REVIEW/)

      expect(updateStatus).not.toHaveBeenCalled()
      expect(virtualFs.has(norm(reviewLedgerFilePath(PROJECT)))).toBe(false)
    })

    it("requireHeterogeneousModel=true 时缺失模型或未知家族分别抛 MISSING/UNKNOWN 错误", async () => {
      const draft = makeDraft()
      const sha = await computeCheckpointDigest(draft.content)
      const commonDeps = {
        listDrafts: async () => [draft],
        updateSessionStatus: vi.fn(async () => null),
      }

      await expect(
        runDraftRecordReview(
          PROJECT,
          {
            draftId: draft.id,
            expectedSha256: sha,
            gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
            writerModel: "claude-sonnet-4",
            requireHeterogeneousModel: true,
          },
          commonDeps,
        ),
      ).rejects.toThrow(/MISSING_MODEL_IDENTITY_FOR_HETERO_REVIEW/)

      await expect(
        runDraftRecordReview(
          PROJECT,
          {
            draftId: draft.id,
            expectedSha256: sha,
            gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
            writerModel: "claude-sonnet-4",
            reviewerModel: "custom-local-7b",
            requireHeterogeneousModel: true,
          },
          commonDeps,
        ),
      ).rejects.toThrow(/UNKNOWN_MODEL_FAMILY_FOR_HETERO_REVIEW/)
    })

    it("异家族放行 + 写入 .novel/review-ledger.json + 返回 latestReviewPointer，且 audit.review_ledger_heatmap 可读取跨口径热力图", async () => {
      const draftV1 = makeDraft({ id: "draft_ch05_r1" })
      const shaV1 = await computeCheckpointDigest(draftV1.content)
      const draftV2 = makeDraft({
        id: "draft_ch05_r2",
        content: "林砚推开书房木门，窗外暴雨如注，寒风卷进半尺青光。\n他沉声道：“此事今夜便定。”\n",
        revisionRound: 2,
      })
      const shaV2 = await computeCheckpointDigest(draftV2.content)

      let persistedStatus: NovelSessionStatus | null = null
      const makeDeps = (draft: ChapterDraft, nowIso: string): Partial<DraftRecordReviewDeps> => ({
        readDraft: async (_p, id) => (id === draft.id ? draft : null),
        listDrafts: async () => [draft],
        updateSessionStatus: async (_p, mutator) => {
          persistedStatus = await mutator(persistedStatus)
          return persistedStatus
        },
        runMechanicalGate: async () => makeCleanMechanicalReport(),
        loadBookRules: absentBookRules,
        skipAdoptionGatePersistence: true,
        nowIso: () => nowIso,
      })

      const first = await runDraftRecordReview(
        PROJECT,
        {
          draftId: draftV1.id,
          expectedSha256: shaV1,
          gates: { consistency: "pass", anti_ai: "pass", quality: "warning" },
          overallScore: 8.1,
          dimensionScores: { thrill: 8.2, character: 8.0, pacing: 7.8 },
          writerModel: "claude-sonnet-4-5",
          reviewerModel: "gemini-2.5-pro",
          reviewCaliber: "cold_blind_hetero",
          requireHeterogeneousModel: true,
          campaignId: "remaster-v1",
        },
        makeDeps(draftV1, "2026-09-01T10:00:00.000Z"),
      )

      expect(first.heterogeneousModelGate?.ok).toBe(true)
      expect(first.heterogeneousModelGate?.code).toBe("HETERO_MODEL_VERIFIED")
      expect(first.latestReviewPointer).toBeDefined()
      expect(first.latestReviewPointer?.ledgerFile).toBe(REVIEW_LEDGER_FILE)
      expect(first.latestReviewPointer?.writerModelFamily).toBe("claude")
      expect(first.latestReviewPointer?.reviewerModelFamily).toBe("gemini")
      expect(first.latestReviewPointer?.overallScore).toBe(8.1)

      const second = await runDraftRecordReview(
        PROJECT,
        {
          draftId: draftV2.id,
          expectedSha256: shaV2,
          gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
          overallScore: 9.3,
          dimensionScores: { thrill: 9.4, character: 9.2, pacing: 9.1 },
          writerModel: "claude-sonnet-4-5",
          reviewerModel: "gpt-5",
          reviewCaliber: "cold_blind_hetero",
          requireHeterogeneousModel: true,
          campaignId: "remaster-v1",
        },
        makeDeps(draftV2, "2026-09-01T11:00:00.000Z"),
      )
      expect(second.latestReviewPointer?.reviewerModelFamily).toBe("gpt")
      expect(second.latestReviewPointer?.overallScore).toBe(9.3)

      const heatmap = await handleAuditReviewLedgerHeatmap(
        { campaignId: "remaster-v1", caliber: "cold_blind_hetero", topLowCount: 5 },
        PROJECT,
      )
      expect(heatmap.ok).toBe(true)
      expect(heatmap.ledgerFile).toBe(REVIEW_LEDGER_FILE)
      expect(heatmap.ledgerPath).toBe(reviewLedgerFilePath(PROJECT))
      expect(heatmap.totalMatchedEntries).toBe(2)
      expect(heatmap.chapterCount).toBe(1)
      expect(heatmap.improvedChapters).toBe(1)
      expect(heatmap.averageDeltaScore).toBe(1.2)
      expect(heatmap.zeroLlm).toBe(true)

      await expect(
        handleAuditReviewLedgerHeatmap({ chapterRange: { start: 10, end: 5 } }, PROJECT),
      ).rejects.toThrow(/不能大于/)
    })

    it("requireHeterogeneousModel 未启用时同家族保持向后兼容不阻断；账本写入失败时 best-effort 降级不炸主流程", async () => {
      const draft = makeDraft()
      const sha = await computeCheckpointDigest(draft.content)
      let status: NovelSessionStatus | null = null

      const res = await runDraftRecordReview(
        PROJECT,
        {
          draftId: draft.id,
          expectedSha256: sha,
          gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
          overallScore: 9.0,
          writerModel: "claude-sonnet-4",
          reviewerModel: "claude-opus-4",
          reviewCaliber: "self_check",
        },
        {
          listDrafts: async () => [draft],
          updateSessionStatus: async (_p, mutator) => {
            status = await mutator(status)
            return status
          },
          runMechanicalGate: async () => makeCleanMechanicalReport(),
          loadBookRules: absentBookRules,
          skipAdoptionGatePersistence: true,
          appendReviewLedger: async () => {
            throw new Error("EACCES: disk read-only")
          },
        },
      )

      expect(res.overallVerdict).toBe("pass")
      expect(res.heterogeneousModelGate?.code).toBe("HETERO_CHECK_SKIPPED")
      expect(res.latestReviewPointer).toBeUndefined()
    })
  })

  describe("2 & 3. rules.get_canonical_terms / rules.upsert_canonical_terms", () => {
    it("支持 merge 新增/更新/deleteIds、replace 覆盖，以及按 category 与 keyword 过滤读取", async () => {
      const up1 = await handleRulesUpsertCanonicalTerms(
        {
          mode: "merge",
          terms: [
            {
              id: "term_shumi",
              category: "official_title",
              canonical: "枢密副使",
              forbiddenVariants: ["枢密付使", "书密副使"],
              note: "北宋兵权官职",
            },
            {
              id: "term_sword",
              category: "martial_skill",
              canonical: "青莲剑诀",
              forbiddenVariants: ["青连剑诀"],
            },
          ],
        },
        PROJECT,
      )
      expect(up1.ok).toBe(true)
      expect(up1.currentCount).toBe(2)

      const filteredByCategory = await handleRulesGetCanonicalTerms(
        { category: "official_title" },
        PROJECT,
      )
      expect(filteredByCategory.filteredCount).toBe(1)
      expect((filteredByCategory.terms as Array<{ id: string }>)[0]?.id).toBe("term_shumi")

      const filteredByKeyword = await handleRulesGetCanonicalTerms(
        { keyword: "青连" },
        PROJECT,
      )
      expect(filteredByKeyword.filteredCount).toBe(1)
      expect((filteredByKeyword.terms as Array<{ id: string }>)[0]?.id).toBe("term_sword")

      const up2 = await handleRulesUpsertCanonicalTerms(
        {
          mode: "merge",
          deleteIds: ["term_sword"],
          terms: [
            {
              id: "term_oath",
              category: "oath_contract",
              canonical: "山河血誓",
              forbiddenVariants: ["山河血事"],
            },
          ],
        },
        PROJECT,
      )
      expect(up2.deletedCount).toBe(1)
      expect(up2.currentCount).toBe(2)

      const up3 = await handleRulesUpsertCanonicalTerms(
        {
          mode: "replace",
          terms: [
            {
              id: "term_only",
              category: "law_decree",
              canonical: "大周律疏",
              forbiddenVariants: ["大周律书"],
            },
          ],
        },
        PROJECT,
      )
      expect(up3.currentCount).toBe(1)

      await expect(handleRulesGetCanonicalTerms({ category: "bad_cat" }, PROJECT)).rejects.toThrow(/category/)
      await expect(handleRulesUpsertCanonicalTerms({}, PROJECT)).rejects.toThrow(/至少须提供/)
    })
  })

  describe("4. gate.check_social_address", () => {
    it("支持 text / draftId / chapterNumber 正文解析，命中显式有向禁用称谓报 fail，损坏规则 JSON 触发 Fail-Closed", async () => {
      seedFile(
        ".novel/social-address-rules.json",
        JSON.stringify({
          version: 1,
          defaultContext: "public",
          rules: [
            {
              id: "addr_lin_to_elder",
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

      const badText = "大殿之上，林砚望着谢长老冷笑道：“老谢，今日你如何交代？”"
      const byText = await handleGateCheckSocialAddress({ text: badText, chapterNumber: 5 }, PROJECT)
      expect(byText.ok).toBe(true)
      expect(byText.source).toBe("text")
      expect(byText.verdict).toBe("fail")
      expect((byText.blockingFindings as unknown[]).length).toBeGreaterThan(0)

      const byDraft = await handleGateCheckSocialAddress(
        { draftId: "draft_addr_1" },
        PROJECT,
        {
          readDraft: async () => makeDraft({ id: "draft_addr_1", content: badText }),
        },
      )
      expect(byDraft.source).toBe("draft")
      expect(byDraft.verdict).toBe("fail")

      const byChapter = await handleGateCheckSocialAddress(
        { chapterNumber: 1 },
        PROJECT,
        {
          listChapters: async () => [{ name: "第1章 议事.md", path: `${PROJECT}/wiki/chapters/ch01.md` }],
          readFileText: async (p) => {
            if (p.endsWith("social-address-rules.json")) {
              return virtualFs.get(norm(p))!
            }
            return "大殿之上，林砚望着谢长老拱手道：“谢长老请上座。”"
          },
        },
      )
      expect(byChapter.source).toBe("chapter")
      expect(byChapter.verdict).toBe("pass")

      seedFile(".novel/social-address-rules.json", "{broken json")
      await expect(
        handleGateCheckSocialAddress({ text: badText }, PROJECT),
      ).rejects.toThrow(/SOCIAL_ADDRESS_RULES_LOAD_FAILED/)
    })
  })

  describe("5. gate.check_zh_proofread", () => {
    it("支持 text/draftId/chapterNumber + eraPack/enableRules 透传并检出时代禁词与占位符", async () => {
      const text = "林砚打开手机看了一眼，心里暗道[待补：补一段回忆]。"
      const res = await handleGateCheckZhProofread(
        {
          text,
          eraPack: "gufeng",
          enableRules: ["era_forbidden", "placeholder"],
        },
        PROJECT,
      )
      expect(res.ok).toBe(true)
      expect(res.source).toBe("text")
      expect(res.hasBlockingPlaceholders).toBe(true)
      expect((res.countsByCategory as Record<string, number>).era_forbidden).toBeGreaterThan(0)
      expect((res.countsByCategory as Record<string, number>).placeholder).toBe(1)

      const byDraft = await handleGateCheckZhProofread(
        { draftId: "draft_pr_1", eraPack: "gufeng" },
        PROJECT,
        {
          readDraft: async () => makeDraft({ id: "draft_pr_1", content: text }),
        },
      )
      expect(byDraft.source).toBe("draft")
      expect(byDraft.hasBlockingPlaceholders).toBe(true)

      await expect(
        handleGateCheckZhProofread({ text, eraPack: "cyberpunk" }, PROJECT),
      ).rejects.toThrow(/eraPack/)
      await expect(
        handleGateCheckZhProofread({ text, enableRules: ["unknown_rule"] }, PROJECT),
      ).rejects.toThrow(/enableRules/)
    })
  })

  describe("6. review.cast_balance", () => {
    it("加载项目章节并运行戏份均衡分析与配角冷宫告警", async () => {
      const chapterFiles: FileNode[] = []
      for (let i = 1; i <= 6; i += 1) {
        const filePath = `${PROJECT}/wiki/chapters/第${i}章.md`
        chapterFiles.push({ name: `第${i}章.md`, path: filePath, is_dir: false })
        const body =
          i === 1
            ? "---\nchapter_number: 1\npov: 林砚\n---\n林砚与苏七在城门会合，苏七递出令牌。"
            : `---\nchapter_number: ${i}\npov: 林砚\n---\n林砚独自潜入城西查案，林砚顺着线索推进。`
        seedFile(filePath, body)
      }
      virtualDirs.set(norm(`${PROJECT}/wiki/chapters`), chapterFiles)

      const res = await handleReviewCastBalance(
        {
          windowSize: 5,
          protagonists: ["林砚"],
          supportingCast: ["苏七"],
          coldBenchThreshold: 4,
        },
        PROJECT,
      )

      expect(res.ok).toBe(true)
      expect(res.loadedChapterCount).toBe(6)
      expect(res.zeroLlm).toBe(true)
      const coldBench = res.coldBench as { alerts: Array<{ characterName: string; absentChapters: number }> }
      expect(coldBench.alerts.length).toBe(1)
      expect(coldBench.alerts[0]?.characterName).toBe("苏七")
      expect(coldBench.alerts[0]?.absentChapters).toBe(5)

      await expect(
        handleReviewCastBalance({ windowSize: 7 }, PROJECT),
      ).rejects.toThrow(/windowSize/)
    })
  })

  describe("7. canon.world_replay_diff", () => {
    it("支持单点 asOfChapter 快照回放与 fromChapter->toChapter 跨章 Diff", async () => {
      seedFile(
        ".novel/character-states.json",
        JSON.stringify({
          lastUpdated: "2026-09-01T00:00:00.000Z",
          characters: [
            {
              name: "林砚",
              status: "存活",
              currentLocation: "京城",
              level: "筑基",
              equipment: ["青霜剑"],
              abilities: ["剑气"],
              relationships: {},
              lastUpdatedChapter: 5,
              chapterSnapshots: {
                "2": {
                  chapterNumber: 2,
                  status: "存活",
                  currentLocation: "青州",
                  level: "炼气",
                  equipment: ["铁剑"],
                  abilities: [],
                },
                "5": {
                  chapterNumber: 5,
                  status: "存活",
                  currentLocation: "京城",
                  level: "筑基",
                  equipment: ["青霜剑"],
                  abilities: ["剑气"],
                },
              },
            },
          ],
        }),
      )
      seedFile(
        ".novel/resource-ledger.json",
        JSON.stringify({
          lastUpdated: "2026-09-01T00:00:00.000Z",
          entries: [
            {
              item: "青霜剑",
              canonicalKey: "qingshuang_sword",
              currentHolder: "林砚",
              acquiredChapter: 4,
              lastAuditedChapter: 5,
              transferHistory: [],
            },
          ],
        }),
      )
      seedFile(
        ".novel/foreshadowing-tracker.json",
        JSON.stringify({
          lastUpdated: "2026-09-01T00:00:00.000Z",
          items: [
            {
              id: "fs_01",
              name: "密诏玉佩",
              description: "玉佩刻字",
              status: "resolved",
              plantedChapter: 1,
              advancedChapters: [3],
              resolvedChapter: 5,
              relatedCharacters: ["林砚"],
              relatedEvents: [],
            },
          ],
        }),
      )

      const single = await handleCanonWorldReplayDiff({ asOfChapter: 2 }, PROJECT)
      expect(single.ok).toBe(true)
      expect(single.mode).toBe("snapshot")
      const snap = single.snapshot as { asOfChapter: number; isReadOnlyReplay: boolean; metrics: { totalResources: number } }
      expect(snap.asOfChapter).toBe(2)
      expect(snap.isReadOnlyReplay).toBe(true)
      expect(snap.metrics.totalResources).toBe(0)

      const diffRes = await handleCanonWorldReplayDiff({ fromChapter: 2, toChapter: 5 }, PROJECT)
      expect(diffRes.ok).toBe(true)
      expect(diffRes.mode).toBe("diff")
      const diff = diffRes.diff as {
        summary: { characterChanged: number; resourceAdded: number; foreshadowingChanged: number; totalChanges: number }
      }
      expect(diff.summary.characterChanged).toBe(1)
      expect(diff.summary.resourceAdded).toBe(1)
      expect(diff.summary.foreshadowingChanged).toBe(1)
      expect(diff.summary.totalChanges).toBeGreaterThanOrEqual(3)

      await expect(
        handleCanonWorldReplayDiff({ fromChapter: 6, toChapter: 2 }, PROJECT),
      ).rejects.toThrow(/不能大于/)
    })
  })

  describe("8. ops.production_cockpit", () => {
    it("聚合正式章、草稿存稿与大纲分卷目标计算存稿水位与燃尽曲线", async () => {
      const nowMs = Date.parse("2026-09-10T12:00:00.000Z")
      const ch1Path = `${PROJECT}/wiki/chapters/第1章.md`
      const ch2Path = `${PROJECT}/wiki/chapters/第2章.md`
      seedFile(ch1Path, "---\nchapter_number: 1\ntitle: 开篇\n---\n" + "甲".repeat(3000), nowMs - 2 * 86_400_000)
      seedFile(ch2Path, "---\nchapter_number: 2\ntitle: 启程\n---\n" + "乙".repeat(3200), nowMs - 86_400_000)
      virtualDirs.set(norm(`${PROJECT}/wiki/chapters`), [
        { name: "第1章.md", path: ch1Path, is_dir: false },
        { name: "第2章.md", path: ch2Path, is_dir: false },
      ])

      const bufferedDraftPath = `${PROJECT}/.qm-drafts/draft_ch03.md`
      const draftBody = "丙".repeat(4000)
      const draftGateSha = await computeCheckpointDigest(JSON.stringify(["第3章 伏击", draftBody]))
      seedFile(
        bufferedDraftPath,
        `---\ndraft_id: draft_ch03\nchapter_name: 第3章 伏击\nstatus: draft\ncreated_at: ${nowMs - 3600_000}\nadoption_gate: passed\nreviewed_body_sha256: ${draftGateSha}\n---\n\n${draftBody}`,
      )
      virtualDirs.set(norm(`${PROJECT}/.qm-drafts`), [
        { name: "draft_ch03.md", path: bufferedDraftPath, is_dir: false },
      ])

      seedFile(
        ".novel/outline-model.json",
        JSON.stringify({
          schemaVersion: 2,
          updatedAt: "2026-09-01T00:00:00.000Z",
          volumes: [
            {
              number: 1,
              title: "第一卷 潜龙",
              arc: "起势",
              chapters: [
                { id: "v01c001", volume: 1, chapter: 1, title: "开篇", pov: "林砚", arc: "起势", entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "开篇", scenes: [], emotion: "" }, updatedAt: "2026-09-01" },
                { id: "v01c002", volume: 1, chapter: 2, title: "启程", pov: "林砚", arc: "起势", entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "启程", scenes: [], emotion: "" }, updatedAt: "2026-09-01" },
                { id: "v01c003", volume: 1, chapter: 3, title: "伏击", pov: "林砚", arc: "起势", entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "伏击", scenes: [], emotion: "" }, updatedAt: "2026-09-01" },
                { id: "v01c004", volume: 1, chapter: 4, title: "破局", pov: "林砚", arc: "起势", entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "破局", scenes: [], emotion: "" }, updatedAt: "2026-09-01" },
              ],
            },
          ],
        }),
      )

      const res = await handleOpsProductionCockpit(
        { dailyTargetWords: 4000, chapterTargetWords: 3000, windowDays: 7, nowMs },
        PROJECT,
      )
      expect(res.ok).toBe(true)
      expect(res.zeroLlm).toBe(true)
      expect(res.chapterCount).toBe(3)
      const metrics = res.metrics as {
        publishedChapters: number
        bufferedChapters: number
        publishedWords: number
        bufferedWords: number
        runwayDays: number
      }
      expect(metrics.publishedChapters).toBe(2)
      expect(metrics.publishedWords).toBe(6200)
      expect(metrics.bufferedChapters).toBe(1)
      expect(metrics.bufferedWords).toBe(4000)
      expect(metrics.runwayDays).toBe(1)

      const burndown = res.volumeBurndown as Array<{ volumeNumber: number; targetWords: number; completedWords: number }>
      expect(burndown).toHaveLength(1)
      expect(burndown[0]?.targetWords).toBe(12000)
      expect(burndown[0]?.completedWords).toBe(10200)

      await expect(
        handleOpsProductionCockpit({ windowDays: 99 }, PROJECT),
      ).rejects.toThrow(/windowDays/)
    })
  })

  describe("9. ops.refactor_plan", () => {
    it("只读扫描项目并生成章号插入/拆分/合并/重排影响矩阵预览", async () => {
      const ch1Path = `${PROJECT}/wiki/chapters/第1章.md`
      const ch2Path = `${PROJECT}/wiki/chapters/第2章.md`
      const ch3Path = `${PROJECT}/wiki/chapters/第3章.md`
      seedFile(ch1Path, "---\nchapter_number: 1\n---\n第一章铺垫。")
      seedFile(ch2Path, "---\nchapter_number: 2\n---\n回顾第1章，引出第3章伏笔。")
      seedFile(ch3Path, "---\nchapter_number: 3\n---\n照应第2章。")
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
                { name: "第1章.md", path: ch1Path, is_dir: false },
                { name: "第2章.md", path: ch2Path, is_dir: false },
                { name: "第3章.md", path: ch3Path, is_dir: false },
              ],
            },
          ],
        },
      ])

      const res = await handleOpsRefactorPlan(
        { operation: { kind: "insert", atChapter: 2, count: 1 } },
        PROJECT,
      )
      expect(res.ok).toBe(true)
      expect(res.zeroLlm).toBe(true)
      const plan = res.plan as {
        readonlyPreviewOnly: boolean
        remapTable: { entries: Array<{ oldChapter: number | null; newChapter: number | null; action: string }> }
        crossReferences: Array<{ rawText: string; remappedChapter: number }>
      }
      expect(plan.readonlyPreviewOnly).toBe(true)
      expect(plan.remapTable.entries.some((e) => e.oldChapter === 2 && e.newChapter === 3 && e.action === "shift")).toBe(true)
      expect(plan.crossReferences.length).toBeGreaterThan(0)

      await expect(
        handleOpsRefactorPlan({ operation: { kind: "invalid" } }, PROJECT),
      ).rejects.toThrow(/operation\.kind/)
    })
  })
})
