// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { TFunction } from "i18next"
import { useWikiStore, type LlmConfig, type NovelConfig } from "@/stores/wiki-store"
import { BLIND_CONTINUATION_PROMOTED_FROM } from "../pipeline/continuation-training"
import { normalizeChapterSnapshot } from "./chapter-snapshot-normalize"

const ingestChapter = vi.fn()
const {
  verifyRebuildOutcome,
  readFileMock,
  writeFileAtomicMock,
  createDirectoryMock,
  markExternalDraftAcceptedInStatus,
  finalizeAcceptedChapter,
  recordPipelineRunEventsMock,
  recordModuleHitMock,
} = vi.hoisted(() => ({
  verifyRebuildOutcome: vi.fn(),
  readFileMock: vi.fn(async (_path: string) => "---\ntype: chapter\nchapter_number: 3\nchapter_status: final\n---\n新正文内容。"),
  writeFileAtomicMock: vi.fn(async (_path: string, _content: string) => undefined),
  createDirectoryMock: vi.fn(async (_path: string) => undefined),
  markExternalDraftAcceptedInStatus: vi.fn(async () => null),
  finalizeAcceptedChapter: vi.fn(async () => undefined),
  recordPipelineRunEventsMock: vi.fn(async () => undefined),
  recordModuleHitMock: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/commands/fs")>()),
  readFile: readFileMock,
  writeFileAtomic: writeFileAtomicMock,
  createDirectory: createDirectoryMock,
}))
vi.mock("./chapter-ingest", () => ({
  ingestChapter: (...args: unknown[]) => ingestChapter(...args),
}))
vi.mock("../novel-session-status", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../novel-session-status")>()),
  markExternalDraftAcceptedInStatus,
}))
vi.mock("./formal-writeback", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./formal-writeback")>()),
  finalizeAcceptedChapter,
}))
vi.mock("./rebuild", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rebuild")>()),
  verifyRebuildOutcome,
}))
vi.mock("../pipeline/pipeline-event-recorder", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/pipeline-event-recorder")>()),
  recordPipelineRunEvents: recordPipelineRunEventsMock,
}))
vi.mock("../telemetry/module-heat", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../telemetry/module-heat")>()),
  recordModuleHit: recordModuleHitMock,
}))

const {
  acceptDraftAndIngest,
  buildIngestActivity,
  classifyMemoryIngest,
  computeJudgeHumanAgreement,
  extractCandidateWritingRulesFromAgreement,
  formatDraftAdoptNote,
  formatMemoryIngest,
  formatPostAcceptAnalysisSummary,
  loadAcceptedTrainingRulePackFromProposals,
  reviewTrainingRulesInProposals,
  stagePendingTrainingRulesToProposals,
} = await import("./accept-draft-with-ingest")

const llmConfig = { provider: "openai", apiKey: "k", model: "m", baseUrl: "" } as unknown as LlmConfig

function novelConfig(overrides: Partial<NovelConfig> = {}): NovelConfig {
  return { ...useWikiStore.getState().novelConfig, autoIngestOnSave: false, ...overrides }
}

const echoT = ((key: string, opts?: Record<string, unknown>) =>
  opts && "defaultValue" in opts ? `${key}:${String(opts.defaultValue)}` : `${key}:${JSON.stringify(opts ?? {})}`) as unknown as TFunction

beforeEach(() => {
  vi.clearAllMocks()
  readFileMock.mockResolvedValue("---\ntype: chapter\nchapter_number: 3\nchapter_status: final\n---\n新正文内容。")
  writeFileAtomicMock.mockResolvedValue(undefined)
  createDirectoryMock.mockResolvedValue(undefined)
  markExternalDraftAcceptedInStatus.mockResolvedValue(null)
  finalizeAcceptedChapter.mockResolvedValue(undefined)
  verifyRebuildOutcome.mockResolvedValue(undefined)
})

describe("accept-draft-with-ingest coverage", () => {
  it("formatMemoryIngest、formatPostAcceptAnalysisSummary、formatDraftAdoptNote 与 buildIngestActivity 覆盖全状态与摘要组合", () => {
    expect(formatMemoryIngest(echoT, { ingest: "skipped-not-final", failReason: "not_final" })).toContain("draftIngestSkippedNotFinal")
    expect(
      formatMemoryIngest(echoT, { ingest: "pending", failReason: "memory_pending", pendingProjections: ["p1"] }),
    ).toContain("draftIngestPending")
    expect(
      formatMemoryIngest(echoT, {
        ingest: "partial",
        failReason: "memory_incomplete",
        failedProjections: ["fp"],
        pendingProjections: ["pp"],
        ledgerSaveFailed: true,
        factsStoreFailed: true,
        canonOutcome: { status: "failed", reason: "err" },
      }),
    ).toContain("draftIngestIncomplete")
    expect(
      formatMemoryIngest(echoT, {
        ingest: "partial",
        failReason: "memory_incomplete",
        canonOutcome: {
          status: "completed",
          report: { written: 0, queued: 1, results: [], reconcile: { consistent: false, divergences: [] } },
        },
      }),
    ).toContain("draftIngestIncomplete")
    expect(
      formatMemoryIngest(echoT, { ingest: "partial", failReason: "memory_incomplete" }),
    ).toContain("draftIngestMissingEvidence")
    expect(
      formatMemoryIngest(echoT, { ingest: "failed", failReason: "ingest_error" }),
    ).toContain("draftIngestUnexpectedError")

    const richResult = {
      formalChapterPath: "/proj/wiki/chapters/chapter-3.md",
      ingest: "ok" as const,
      replanDraft: {
        status: "pending_draft" as const,
        draftOnly: true as const,
        riskLevel: "medium" as const,
        totalStaleChapters: 1,
        boundedCount: 1,
        truncated: false,
        items: [{ chapterNumber: 4, action: "recheck_continuity" as const, reason: "变动", affectedEntities: ["林澈"], suggestedPrompts: ["核对"] }],
        summary: "s",
      },
      candidateWritingRules: {
        status: "pending" as const,
        draftOnly: true as const,
        targetLayer: "pending_writing_rules" as const,
        agreementRate: 1,
        createdFromFindings: 1,
        rules: [{ ruleId: "r1", status: "pending" as const, category: "pacing", ruleText: "rule", rationale: "why", confidence: 0.8, supportCount: 1, sourceTypes: ["pacing"] }],
      },
      continuationTrainingRules: [
        {
          id: "tr1",
          sourceChapter: 1,
          pattern: "dialog_beat",
          directive: "对话接动作",
          dimension: "pacing" as const,
          confidence: 0.8,
          supportCount: 2,
          sourceChapters: [1, 2],
          promotedFrom: BLIND_CONTINUATION_PROMOTED_FROM,
          status: "pending" as const,
        },
      ],
      evidenceReadBackCount: 2,
    }
    const summary = formatPostAcceptAnalysisSummary(echoT, richResult)
    expect(summary).toContain("已生成 1 章重规划草案")
    expect(summary).toContain("已提炼 1 条候选写作规则")
    expect(summary).toContain("已提炼 1 条续写训练规则")
    expect(summary).toContain("已回读确认 2 条正史原文溯源")

    expect(formatDraftAdoptNote(echoT, richResult, "/custom/ch3.md")).toContain("/custom/ch3.md")
    expect(formatDraftAdoptNote(echoT, { formalChapterPath: "/proj/ch3.md", ingest: "ok" })).not.toContain("undefined")
    expect(buildIngestActivity(richResult, 1000).content).toContain("已生成")
  })

  it("acceptDraftAndIngest 覆盖 pre/post 读错、无章节号、hydrate stores/status/proposals 去重与自动摄取全分支", async () => {
    const pp = "/proj-cov"
    const formalPath = `${pp}/wiki/chapters/prologue.md`

    readFileMock.mockImplementation(async (p: string) => {
      if (p === formalPath) throw new Error("cannot read accepted")
      throw new Error("missing")
    })
    markExternalDraftAcceptedInStatus.mockRejectedValueOnce(new Error("sync fail"))

    const readFailRes = await acceptDraftAndIngest({
      projectPath: pp,
      formalChapterPath: formalPath,
      draftId: "d1",
      accept: async () => {},
      novelConfig: novelConfig({ autoIngestOnSave: false }),
      llmConfig,
    })
    expect(readFailRes.ingest).toBe("skipped-config")
    expect(finalizeAcceptedChapter).not.toHaveBeenCalled()

    // 真实 hydrate stores + status + 去重 post-accept-proposals
    const ch5Path = `${pp}/wiki/chapters/chapter-05.md`
    let acceptReads = 0
    readFileMock.mockImplementation(async (p: string) => {
      if (p === ch5Path) {
        acceptReads += 1
        return acceptReads === 1
          ? "林澈拔出玄铁剑，转身走进酒馆。他心中五味杂陈，停下脚步。"
          : "林澈走进酒馆，环顾四周。\n\n夜风微凉。"
      }
      if (p.endsWith("character-states.json")) {
        return "\uFEFF" + JSON.stringify({ characters: [null, { id: "c1", characterName: "林澈" }, { characterName: "无ID角色" }] })
      }
      if (p.endsWith("foreshadowing-tracker.json")) {
        return JSON.stringify({ items: [null, { id: "fs1", name: "玄铁剑" }] })
      }
      if (p.endsWith("subplot-board.json")) {
        return JSON.stringify({ items: [{ id: "sb1", title: "玄铁剑之谜" }] })
      }
      if (p.endsWith("facts.json")) {
        return JSON.stringify({ facts: [{ id: "f1", subject: "林澈", predicate: "持有", object: "玄铁剑", valid_at: 1, invalid_at: 6 }] })
      }
      if (p.endsWith("chapter-summaries.json")) {
        return JSON.stringify({
          entries: [{
            chapter: 6,
            happened: "林澈追查玄铁剑下落",
            keyReveals: ["线索", 42],
            stateChanges: [{ entity: "林澈", change: "出发" }, null],
          }],
        })
      }
      if (p.endsWith("status.json")) {
        return JSON.stringify({
          review_results: [{ message: "删除「转身走进酒馆」", type: "pacing", severity: "warning", evidence: "转身走进酒馆" }],
          decision_gates: {
            consistency: {
              findings: [
                { message: "删除「转身走进酒馆」", type: "pacing", severity: "warning", evidence: "转身走进酒馆" },
                { message: "", type: "skip" },
                { message: "第1段：保留玄铁剑冲突" },
              ],
            },
          },
        })
      }
      if (p.endsWith("post-accept-proposals.json")) {
        return JSON.stringify({
          entries: [
            null,
            { id: "p-old", status: "pending_review", draftOnly: true, createdAt: "t", formalChapterPath: ch5Path, chapterNumber: 5 },
          ],
        })
      }
      throw new Error("enoent")
    })

    const badIngestResult = {
      snapshot: normalizeChapterSnapshot({ chapterNumber: 5, snapshotId: "ch5-r1", revision: 1, isHistorical: false }),
      receipt: {
        readPath: ch5Path,
        chapterNumber: 5,
        bodySha256: "b",
        contentSha256: "c",
        snapshotIdAtExtractionCommit: "ch5-r1",
        snapshotRevisionAtExtractionCommit: 1,
        snapshotJsonSha256AtExtractionCommit: "j",
        canonOutcome: { status: "skipped", reason: "no_facts" },
      },
      projectionReceipt: { revision: 2 },
      ledgerSaveFailed: false,
      factsStoreFailed: false,
      failedProjections: [],
      pendingProjections: [],
      committedProjections: ["sync_snapshot_to_memory"],
      canonOutcome: { status: "skipped", reason: "no_facts" },
      selfHeal: { triggered: false, healed: false },
      sourceBinding: { verified: true },
      evidenceReadBackCount: 3,
    }
    ingestChapter.mockResolvedValueOnce(badIngestResult)
    writeFileAtomicMock.mockRejectedValueOnce(new Error("persist warn"))

    const hydratedRes = await acceptDraftAndIngest({
      projectPath: pp,
      formalChapterPath: ch5Path,
      draftId: "d5",
      accept: async () => {},
      novelConfig: novelConfig({ autoIngestOnSave: true }),
      llmConfig,
      continuationTraining: {
        chapters: [
          { chapterNumber: 1, content: "短章一" },
          { chapterNumber: 2, content: "短章二" },
        ],
        minChapterChars: 9999,
      },
    })
    expect(hydratedRes.ingest).toBe("ok")
    expect(hydratedRes.evidenceReadBackCount).toBe(3)
    expect(hydratedRes.replanDraft?.items.length).toBeGreaterThanOrEqual(1)
    expect(hydratedRes.candidateWritingRules?.rules.length).toBeGreaterThanOrEqual(1)
    expect(finalizeAcceptedChapter).toHaveBeenCalledWith(expect.objectContaining({ chapterNumber: 5 }))

    // no usable LLM -> skipped-no-model; ingestChapter throw -> failed/ingest_error
    acceptReads = 0
    const noLlm = { provider: "openai", apiKey: "", model: "m", baseUrl: "" } as unknown as LlmConfig
    const noModelRes = await acceptDraftAndIngest({
      projectPath: pp,
      formalChapterPath: ch5Path,
      accept: async () => {},
      novelConfig: novelConfig({ autoIngestOnSave: true }),
      llmConfig: noLlm,
    })
    expect(noModelRes.ingest).toBe("skipped-no-model")

    acceptReads = 0
    ingestChapter.mockRejectedValueOnce(new Error("crash"))
    const crashRes = await acceptDraftAndIngest({
      projectPath: pp,
      formalChapterPath: ch5Path,
      draftId: "d5-crash",
      skipFinalize: true,
      accept: async () => {},
      novelConfig: novelConfig({ autoIngestOnSave: true }),
      llmConfig,
    })
    expect(crashRes.ingest).toBe("failed")
    expect(crashRes.failReason).toBe("ingest_error")
  })

  it("computeJudgeHumanAgreement、extractCandidateWritingRulesFromAgreement 与 proposals 暂存/审阅/加载", async () => {
    const emptyNoEdit = computeJudgeHumanAgreement([], { before: "同一句", after: "同一句" })
    expect(emptyNoEdit.agreementRate).toBe(1)

    const agreedFinding = computeJudgeHumanAgreement(
      [{ message: "第1段包含「心中五味杂陈」等套话" }, { type: "pacing", message: "未改动项" }],
      { before: "第一段心中五味杂陈。\n\n第二段平稳推进。", after: "第一段她指尖微颤。\n\n第二段平稳推进。" },
    )
    expect(agreedFinding.agreedCount).toBe(1)
    expect(agreedFinding.items[1]?.reason).toBe("人工修订未改动该问题线索")

    const noEditFinding = computeJudgeHumanAgreement(
      [{ message: "第1段存在问题" }],
      { before: "原句", after: "原句" },
    )
    expect(noEditFinding.items[0]?.reason).toBe("正文无人工改动")

    const slopRules = extractCandidateWritingRulesFromAgreement(
      computeJudgeHumanAgreement([], {
        before: "他心中五味杂陈。\n\n空气仿佛凝固。",
        after: "他垂下眼帘。",
      }),
      { minSupport: 1 },
    )
    expect(slopRules.rules.some((r) => r.category === "anti_ai_human_preference")).toBe(true)

    await expect(
      stagePendingTrainingRulesToProposals("/proj", [
        {
          id: "bad",
          sourceChapter: 1,
          pattern: "dialog_beat",
          directive: "指令",
          dimension: "pacing" as const,
          confidence: 0.8,
          supportCount: 1,
          sourceChapters: [1],
          promotedFrom: BLIND_CONTINUATION_PROMOTED_FROM,
          status: "accepted" as unknown as "pending",
        },
      ]),
    ).rejects.toThrow('status="pending"')

    expect(await stagePendingTrainingRulesToProposals("/proj", [])).toBe(0)

    const stagedCount = await stagePendingTrainingRulesToProposals(
      "/proj",
      [
        {
          id: "tr-p1",
          sourceChapter: 1,
          pattern: "dialog_beat",
          directive: "避免空泛抒情，改写具体动作",
          dimension: "pacing" as const,
          confidence: 0.82,
          supportCount: 2,
          sourceChapters: [1, 2],
          promotedFrom: BLIND_CONTINUATION_PROMOTED_FROM,
          status: "pending",
        },
      ],
      { formalChapterPath: "/proj/wiki/chapters/ch2.md", chapterNumber: 2 },
    )
    expect(stagedCount).toBe(1)

    const storedProposals = JSON.stringify({
      entries: [
        {
          id: "p-has-drafts",
          status: "pending_review",
          draftOnly: true,
          createdAt: "2026-01-01T00:00:00Z",
          candidateWritingRules: { status: "pending", draftOnly: true, targetLayer: "pending_writing_rules", agreementRate: 1, createdFromFindings: 1, rules: [{ ruleId: "c1", status: "pending", category: "p", ruleText: "t", rationale: "r", confidence: 0.8, supportCount: 1, sourceTypes: ["p"] }] },
          replanDraft: { status: "pending_draft", draftOnly: true, riskLevel: "low", totalStaleChapters: 1, boundedCount: 1, truncated: false, items: [{ chapterNumber: 3, action: "recheck_continuity", reason: "r", affectedEntities: [], suggestedPrompts: [] }], summary: "" },
          continuationTrainingRules: [
            { id: "tr-acc", pattern: "p1", directive: "具体描写动作反应", dimension: "pacing", confidence: 0.8, supportCount: 2, sourceChapters: [1], promotedFrom: BLIND_CONTINUATION_PROMOTED_FROM, status: "pending" },
            { id: "tr-rej", pattern: "p2", directive: "去掉多余过渡句", dimension: "pacing", confidence: 0.8, supportCount: 2, sourceChapters: [1], promotedFrom: BLIND_CONTINUATION_PROMOTED_FROM, status: "pending" },
            { id: "tr-done", pattern: "p3", directive: "保持段落节奏短促", dimension: "pacing", confidence: 0.8, supportCount: 2, sourceChapters: [1], promotedFrom: BLIND_CONTINUATION_PROMOTED_FROM, status: "accepted", acceptedAt: "2026-01-01T00:00:00Z" },
          ],
        },
        {
          id: "p-no-rules",
          status: "reviewed",
          draftOnly: true,
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    })
    readFileMock.mockResolvedValueOnce(storedProposals)
    const reviewRes = await reviewTrainingRulesInProposals("/proj", {
      acceptIds: ["tr-acc"],
      rejectIds: ["tr-rej"],
      rejectionReason: "不适用",
    })
    expect(reviewRes.acceptedRules.map((r) => r.id)).toEqual(["tr-acc"])
    expect(reviewRes.rejectedIds).toEqual(["tr-rej"])
    expect(writeFileAtomicMock).toHaveBeenCalledTimes(2)

    writeFileAtomicMock.mockClear()
    readFileMock.mockResolvedValueOnce(storedProposals)
    const noChangeRes = await reviewTrainingRulesInProposals("/proj", { acceptIds: ["missing-id"] })
    expect(noChangeRes.acceptedRules).toEqual([])
    expect(writeFileAtomicMock).not.toHaveBeenCalled()

    readFileMock.mockResolvedValueOnce(storedProposals)
    const loadedPack = await loadAcceptedTrainingRulePackFromProposals("/proj")
    expect(loadedPack.rules).toHaveLength(1)
    expect(loadedPack.rules[0]?.id).toBe("tr-done")
  })

  it("覆盖无章号采纳、safeReadJson 非对象、status 缺项、proposals 空条目/legacy pending、editImpact 抛错与同意率边界", async () => {
    const pp = "/proj-edge"
    const noNumPath = `${pp}/wiki/chapters/prologue-only.md`
    readFileMock.mockImplementation(async (filePath: string) => {
      if (filePath === noNumPath) return "---\ntype: chapter\nchapter_status: final\n---\n前文内容。"
      if (filePath.endsWith("/facts.json")) return "null"
      if (filePath.endsWith("/status.json")) {
        return JSON.stringify({
          review_results: [{ type: "style", message: "套话问题" }, { message: "" }],
        })
      }
      if (filePath.endsWith("/post-accept-proposals.json")) {
        return JSON.stringify({
          entries: [
            {},
            {
              id: "dup-no-num",
              formalChapterPath: noNumPath,
              replanDraft: { items: [{}] },
              candidateWritingRules: { rules: [{}] },
              continuationTrainingRules: [{ id: "tr1" }],
            },
          ],
        })
      }
      return ""
    })
    ingestChapter.mockResolvedValueOnce({
      snapshot: normalizeChapterSnapshot({ chapterId: "prologue", chapterNumber: 1 }),
      receipt: {
        chapterNumber: 1,
        readPath: noNumPath,
        snapshotRevisionAtExtractionCommit: 1,
      },
      projectionReceipt: { revision: 2 },
      ledgerSaveFailed: false,
      factsStoreFailed: false,
      failedProjections: [],
      committedProjections: ["sync_snapshot_to_memory"],
      pendingProjections: [],
      canonOutcome: { status: "skipped", reason: "no_facts" },
      warnings: [],
    })

    const brokenStores = {
      get canonEdges(): never[] {
        throw new Error("impact stores crash")
      },
      downstreamChapters: [],
    }
    const res = await acceptDraftAndIngest({
      projectPath: pp,
      formalChapterPath: noNumPath,
      accept: async () => {},
      novelConfig: novelConfig({ autoIngestOnSave: true }),
      llmConfig,
      previousContent: "旧一段内容。",
      editImpactStores: brokenStores,
    })
    expect(res.ingest).toBe("ok")
    expect(res.replanDraft).toBeUndefined()

    // no rules/replan/training + empty agreement / minSupport skip / omit acceptIds & legacy pending
    const agreement = computeJudgeHumanAgreement(
      [{ message: "   " }, { type: "pacing", message: "第88段越界" }],
      { before: "仅有一段旧文。", after: "仅有一段新文。" },
    )
    expect(agreement.totalFindings).toBe(2)

    const insufficientRules = extractCandidateWritingRulesFromAgreement(
      computeJudgeHumanAgreement(
        [{ type: "pacing", message: "单样本节奏" }],
        { before: "原段。", after: "改后段。" },
      ),
    )
    expect(insufficientRules.rules).toEqual([])

    const legacyPendingDoc = JSON.stringify({
      entries: [
        {
          id: "p-legacy",
          status: "pending",
          draftOnly: true,
          createdAt: "2026-01-01T00:00:00Z",
          continuationTrainingRules: [
            {
              id: "tr-legacy",
              pattern: "p1",
              directive: "保留动作锚点",
              dimension: "pacing" as const,
              confidence: 0.9,
              supportCount: 2,
              sourceChapters: [1],
              promotedFrom: BLIND_CONTINUATION_PROMOTED_FROM,
              status: "pending",
            },
          ],
        },
      ],
    })
    readFileMock.mockResolvedValueOnce(legacyPendingDoc)
    const rejOnly = await reviewTrainingRulesInProposals("/proj", { rejectIds: ["tr-legacy"] })
    expect(rejOnly.rejectedIds).toEqual(["tr-legacy"])

    readFileMock.mockResolvedValueOnce(JSON.stringify({ version: 1 }))
    const emptyPack = await loadAcceptedTrainingRulePackFromProposals("/proj")
    expect(emptyPack.rules).toEqual([])
  })
})

describe("accept-draft-with-ingest w30 complementary coverage", () => {
  it("classifyMemoryIngest 覆盖 snapshot=null 且 failReason=no_llm 分支", () => {
    const out = classifyMemoryIngest({
      snapshot: null,
      failReason: "no_llm",
    } as unknown as Parameters<typeof classifyMemoryIngest>[0])
    expect(out).toEqual({ ingest: "skipped-no-model", failReason: "no_llm" })
  })

  it("hydrate stores/findings 缺省字段、无章号采纳提案落盘、无 previousContent 与空白 formalChapterPath", async () => {
    const pp = "/proj-w30"
    const noNumPath = `${pp}/wiki/chapters/epilogue.md`

    // 1) preAccept 读失败（effectivePrev=undefined）+ editImpactStores={} + reviewFindings（无章号）
    let calls = 0
    readFileMock.mockImplementation(async (p: string) => {
      if (p === noNumPath) {
        calls += 1
        if (calls === 1) throw new Error("ENOENT before accept")
        return "---\ntype: chapter\nchapter_status: final\n---\n尾声正文内容。"
      }
      if (p.endsWith("/facts.json")) {
        return JSON.stringify({
          facts: [{ id: "f-novalid", subject: "林澈", predicate: "认识", object: "苏晴" }],
        })
      }
      if (p.endsWith("/chapter-summaries.json")) {
        return JSON.stringify({
          entries: [{ chapter: 9 }],
        })
      }
      if (p.endsWith("/status.json")) {
        return JSON.stringify({
          // 刻意省略 review_results 数组，仅保留 decision_gates.anti_ai.findings（含 null 与 suggestion）
          decision_gates: {
            anti_ai: {
              findings: [
                null,
                "bad-item",
                { type: "style", message: "第1段存在空泛词", suggestion: "替换为具体动作" },
              ],
            },
          },
        })
      }
      throw new Error("enoent")
    })

    const noPrevRes = await acceptDraftAndIngest({
      projectPath: pp,
      formalChapterPath: noNumPath,
      draftId: "draft-epilogue-1",
      accept: async () => {},
      novelConfig: novelConfig({ autoIngestOnSave: false }),
      llmConfig,
      editImpactStores: {},
    })
    expect(noPrevRes.ingest).toBe("skipped-config")
    // 无章号 -> finalizeAcceptedChapter 早退不调用
    expect(finalizeAcceptedChapter).not.toHaveBeenCalled()
    expect(noPrevRes.judgeAgreement?.totalFindings).toBe(1)

    // 2) hydrateEditImpactStores 实际读取缺 valid_at 的 facts 与缺 happened/keyReveals/stateChanges 的 summary，
    //    并触发无章号 candidateWritingRules -> persistPostAcceptProposals（chapterNumber ?? "ch"）
    readFileMock.mockImplementation(async (p: string) => {
      if (p === noNumPath) {
        return "---\ntype: chapter\nchapter_status: final\n---\n他垂下眼帘，收起长剑。"
      }
      if (p.endsWith("/facts.json")) {
        return JSON.stringify({
          facts: [{ id: "f-novalid", subject: "林澈", predicate: "认识", object: "苏晴" }],
        })
      }
      if (p.endsWith("/chapter-summaries.json")) {
        return JSON.stringify({
          entries: [{ chapter: 9 }],
        })
      }
      if (p.endsWith("/status.json")) {
        return JSON.stringify({
          decision_gates: {
            anti_ai: {
              findings: [
                null,
                { type: "pacing", message: "第1段含「心中五味杂陈」", evidence: "心中五味杂陈", suggestion: "改动作" },
                { type: "pacing", message: "第1段含「空气仿佛凝固」", evidence: "空气仿佛凝固", suggestion: "删套话" },
              ],
            },
          },
        })
      }
      throw new Error("enoent")
    })

    const withProposalRes = await acceptDraftAndIngest({
      projectPath: pp,
      formalChapterPath: noNumPath,
      draftId: "draft-epilogue-2",
      accept: async () => {},
      novelConfig: novelConfig({ autoIngestOnSave: false }),
      llmConfig,
      previousContent: "他心中五味杂陈，空气仿佛凝固。",
    })
    expect(withProposalRes.ingest).toBe("skipped-config")
    expect(withProposalRes.candidateWritingRules?.rules.length).toBeGreaterThanOrEqual(1)
    expect(writeFileAtomicMock).toHaveBeenCalled()
    const proposalWriteCall = writeFileAtomicMock.mock.calls.find(
      (call) => typeof call[0] === "string" && call[0].endsWith("/post-accept-proposals.json"),
    )
    expect(proposalWriteCall).toBeDefined()
    const writtenJson = String(proposalWriteCall?.[1] ?? "")
    expect(writtenJson).toContain(":ch\"")

    // 3) formalChapterPath 为空白串 -> telemetry evidenceRefs 为 []
    readFileMock.mockRejectedValue(new Error("enoent"))
    recordPipelineRunEventsMock.mockClear()
    const blankPathRes = await acceptDraftAndIngest({
      projectPath: pp,
      formalChapterPath: "   ",
      accept: async () => {},
      novelConfig: novelConfig({ autoIngestOnSave: false }),
      llmConfig,
    })
    expect(blankPathRes.ingest).toBe("skipped-config")
    expect(recordPipelineRunEventsMock).toHaveBeenCalledWith(
      pp,
      expect.arrayContaining([expect.objectContaining({ kind: "accept", evidenceRefs: [] })]),
    )
  })

  it("pending ingest 仍记录 chapter-ingest 模块命中与 kb-rebuild pending 事件，且不调用 verifyRebuildOutcome", async () => {
    const pp = "/proj-pending-telemetry"
    const formalPath = `${pp}/wiki/chapters/chapter-03.md`
    readFileMock.mockResolvedValue("---\ntype: chapter\nchapter_number: 3\nchapter_status: final\n---\n待投影正文。")
    ingestChapter.mockResolvedValueOnce({
      snapshot: normalizeChapterSnapshot({ chapterNumber: 3, snapshotId: "ch3-r7", revision: 7, isHistorical: false }),
      receipt: {
        readPath: formalPath,
        chapterNumber: 3,
        bodySha256: "b",
        contentSha256: "c",
        snapshotIdAtExtractionCommit: "ch3-r7",
        snapshotRevisionAtExtractionCommit: 7,
        snapshotJsonSha256AtExtractionCommit: "j",
        canonOutcome: { status: "skipped", reason: "no_facts" },
      },
      projectionReceipt: { revision: 8 },
      ledgerSaveFailed: false,
      factsStoreFailed: false,
      failedProjections: [],
      pendingProjections: ["sync_foreshadowing"],
      committedProjections: ["sync_snapshot_to_memory"],
      canonOutcome: { status: "skipped", reason: "no_facts" },
      selfHeal: { triggered: false, healed: false },
      sourceBinding: { verified: true },
    })

    const out = await acceptDraftAndIngest({
      projectPath: pp,
      formalChapterPath: formalPath,
      accept: async () => {},
      novelConfig: novelConfig({ autoIngestOnSave: true }),
      llmConfig,
    })

    expect(out.ingest).toBe("pending")
    expect(out.failReason).toBe("memory_pending")
    expect(verifyRebuildOutcome).not.toHaveBeenCalled()
    expect(recordModuleHitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "src/lib/novel/chapter/accept-draft-with-ingest.ts",
        ok: true,
      }),
    )
    expect(recordModuleHitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "src/lib/novel/chapter/chapter-ingest.ts",
        ok: true,
        detail: "摄取与回流 (pending)",
      }),
    )
    expect(recordPipelineRunEventsMock).toHaveBeenCalledWith(
      pp,
      expect.arrayContaining([
        expect.objectContaining({
          kind: "accept",
          actor: "user",
          chapterId: 3,
          payload: { ingest: "pending" },
        }),
        expect.objectContaining({
          kind: "kb-rebuild",
          actor: "system",
          chapterId: 3,
          payload: { stage: "reflow", ingest: "pending" },
        }),
      ]),
    )
  })
})
