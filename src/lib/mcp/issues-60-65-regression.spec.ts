// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Issues #60–#65 综合回归测试：
 * - #61：反派/敌对角色负面情绪不触发全局情绪熔断器
 * - #62：particle-ledger 过滤非伤情复合词 + character-states 清除幽灵 deathChapter
 * - #63：draft.archive 零删文件安全归档 & ready 终稿保护
 * - #64：resolveNovelModel 三层全局槽位回退 & projection.rebuild_community_summary 账本清零
 * - #65：proposals.list / proposals.resolve 闭环（prune 永久保护已采纳训练规则）
 */

import { describe, expect, it, vi } from "vitest"
import {
  checkEmotionCircuitBreaker,
  filterEmotionLedgerForBreaker,
  getCircuitBreakerStatus,
  isAntagonistRoleText,
  parseCharacterEntityRoleMeta,
  type EmotionLedgerStore,
} from "@/lib/novel/planning/emotion-ledger"
import { foldParticleEntries } from "@/lib/novel/memory/particle-ledger"
import {
  excludeDeadFromCast,
  sanitizeCharacterVitalConsistency,
  type CharacterState,
} from "@/lib/novel/character/character-state"
import {
  isCharacterCurrentlyAlive,
  normalizeCharacterStateStore,
} from "@/components/novel/state-ledger-model"
import {
  applyPostAcceptProposalResolution,
  summarizePostAcceptProposalEntry,
} from "@/lib/novel/chapter/accept-draft-training-rules"
import type { PostAcceptProposalEntry } from "@/lib/novel/chapter"
import { resolveNovelModel } from "@/lib/novel/tools/model-resolver"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { runDraftArchive, runProjectionRebuildCommunitySummary } from "./governance-tools"

describe("Issue #61: 反派负面情绪不触发全局情绪熔断器", () => {
  const ledger: EmotionLedgerStore = {
    entries: [
      {
        characterName: "周守业",
        valence: 0.4,
        arousal: 0.2,
        dominance: 0.5,
        netValue: 0.37,
        lastUpdatedChapter: 27,
        history: [],
      },
      {
        characterName: "晏无瑕",
        valence: -0.9,
        arousal: 0.8,
        dominance: -0.9,
        netValue: -2.3,
        lastUpdatedChapter: 27,
        history: [{ chapter: 27, delta: -1.9, reason: "计谋败露吃瘪" }],
      },
    ],
    lastUpdated: "2026-12-28T00:00:00Z",
  }

  it("解析角色卡 frontmatter 正确识别反派/敌对阵营且不误杀主角", () => {
    const villainMeta = parseCharacterEntityRoleMeta(
      "---\nname: 晏无瑕\nrole: 宿敌/大反派\naliases: [无瑕真人]\n---\n# 晏无瑕",
      "晏无瑕",
    )
    expect(villainMeta.name).toBe("晏无瑕")
    expect(villainMeta.aliases).toEqual(["无瑕真人"])
    expect(isAntagonistRoleText(villainMeta.roleText)).toBe(true)

    const heroMeta = parseCharacterEntityRoleMeta(
      "---\nname: 周守业\nrole: 第一主角（与宿敌对峙）\n---\n# 周守业",
      "周守业",
    )
    expect(isAntagonistRoleText(heroMeta.roleText)).toBe(false)
  })

  it("排除反派后熔断器保持 open，而主角真实承压仍正常触发 tripped", () => {
    const unfiltered = checkEmotionCircuitBreaker(ledger, -1.5, 27)
    expect(unfiltered.tripped).toBe(true)

    const filtered = checkEmotionCircuitBreaker(ledger, -1.5, 27, {
      excludedCharacterNames: ["晏无瑕"],
    })
    expect(filtered.tripped).toBe(false)
    expect(
      getCircuitBreakerStatus(ledger, -1.5, 27, { excludedCharacterNames: ["晏无瑕"] }).status,
    ).toBe("open")

    const stressedHeroLedger: EmotionLedgerStore = {
      ...ledger,
      entries: [
        { ...ledger.entries[0]!, netValue: -2.1 },
        ledger.entries[1]!,
      ],
    }
    const heroTripped = checkEmotionCircuitBreaker(stressedHeroLedger, -1.5, 27, {
      excludedCharacterNames: ["晏无瑕"],
    })
    expect(heroTripped.tripped).toBe(true)
    expect(heroTripped.reason).toContain("周守业")
    expect(filterEmotionLedgerForBreaker(ledger).entries).toHaveLength(2)
  })
})

describe("Issue #62: particle-ledger 防误判 injury 与幽灵 deathChapter 清洗", () => {
  it("忽略血指印/断流/决断/裂纹等非伤情复合词，但保留真实受创/重伤记录", () => {
    const entries = foldParticleEntries({
      chapterId: "ch-12",
      chapterNumber: 12,
      chapterTitle: "第12章",
      summary: "摘要",
      characters: ["周守业", "赵九", "李四"],
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [
        "周守业：按了血指印立下契约，随即灵脉断流、心志决断，石碑出现裂纹",
        "赵九：左臂受创，吐血退避",
        "李四：胸口重伤昏迷",
      ],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
    })

    const injuries = entries.filter((e) => e.kind === "injury")
    expect(injuries.map((e) => e.character)).toEqual(["赵九", "李四"])
  })

  it("isAlive=true 与幽灵 deathChapter 共存时清洗幽灵 deathChapter 且判定存活", () => {
    const ghostChar: CharacterState = {
      characterName: "沈青",
      currentLocation: "青云宗",
      status: "正常修行",
      equipment: [],
      abilities: [],
      relationships: {},
      lastUpdatedChapter: 15,
      lastUpdatedAt: "2026-12-28T00:00:00Z",
      isAlive: true,
      deathChapter: 3,
    }
    expect(isCharacterCurrentlyAlive(ghostChar)).toBe(true)
    expect(
      excludeDeadFromCast(["沈青"], { characters: [ghostChar], lastUpdated: "" }).alive,
    ).toEqual(["沈青"])

    const sanitized = sanitizeCharacterVitalConsistency(ghostChar)
    expect(sanitized.isAlive).toBe(true)
    expect(sanitized.deathChapter).toBeUndefined()

    const normalizedStore = normalizeCharacterStateStore({
      characters: [ghostChar],
      lastUpdated: "2026-12-28T00:00:00Z",
    })
    expect(normalizedStore.characters[0]?.isAlive).toBe(true)
    expect(normalizedStore.characters[0]?.deathChapter).toBeUndefined()
  })
})

describe("Issue #63: draft.archive 零物理删除归档与 ready 终稿保护", () => {
  function makeDraft(overrides: Partial<ChapterDraft>): ChapterDraft {
    return {
      id: "d-1",
      chapterName: "第01章 开局",
      content: "正文内容",
      createdAt: 1000,
      status: "draft",
      ...overrides,
    }
  }

  it("默认保护 ready 终稿不被显式归档，force=true 可显式覆盖且零删文件", async () => {
    const readyDraft = makeDraft({
      id: "d-ready",
      adoptionGate: { status: "passed", bodySha256: "a".repeat(64) },
    })
    const staleDraft = makeDraft({
      id: "d-stale",
      adoptionGate: { status: "blocked" },
    })
    const draftsById = new Map<string, ChapterDraft>([
      [readyDraft.id, readyDraft],
      [staleDraft.id, staleDraft],
    ])
    const discardDraft = vi.fn(async (_pp: string, id: string) => {
      const target = draftsById.get(id)
      if (target) draftsById.set(id, { ...target, status: "failed" })
    })
    const appendAuditLog = vi.fn(async () => "/proj/.qm-drafts/archive-audit.jsonl")

    const res1 = await runDraftArchive(
      "/proj",
      { draftIds: ["d-ready", "d-stale"] },
      {
        readDraft: async (_pp, id) => draftsById.get(id) ?? null,
        listDrafts: async () => Array.from(draftsById.values()),
        discardDraft,
        appendAuditLog,
      },
    )
    expect(res1.archivedIds).toEqual(["d-stale"])
    expect(res1.skipped).toEqual([
      { draftId: "d-ready", reason: "protected_ready_draft (pass force=true to override)" },
    ])
    expect(res1.remainingActiveDraftCount).toBe(1)
    expect(res1.physicalFilesDeleted).toBe(0)
    expect(appendAuditLog).toHaveBeenCalledTimes(1)

    const res2 = await runDraftArchive(
      "/proj",
      { draftId: "d-ready", force: true },
      {
        readDraft: async (_pp, id) => draftsById.get(id) ?? null,
        listDrafts: async () => Array.from(draftsById.values()),
        discardDraft,
        appendAuditLog,
      },
    )
    expect(res2.archivedIds).toEqual(["d-ready"])
    expect(res2.remainingActiveDraftCount).toBe(0)
  })
})

describe("Issue #64: resolveNovelModel 三层继承与 projection.rebuild_community_summary", () => {
  const baseLlm: LlmConfig = {
    provider: "openai",
    apiKey: "sk-test",
    ollamaUrl: "",
    customEndpoint: "https://api.example.com/v1",
    model: "base-fallback",
    maxContextSize: 32000,
  }

  it("项目槽位留空时优先继承全局 novelConfig 槽位，再回退 aiChatModel / defaultLlmModel", () => {
    const projectNovel = { summaryModel: "", extractModel: "" } as NovelConfig
    const resolvedFromGlobal = resolveNovelModel(baseLlm, projectNovel, "summary", {
      providerConfigs: {},
      aiChatModel: "chat-model",
      defaultLlmModel: "default-model",
      globalNovelConfig: { summaryModel: "global-summary-fast" },
    })
    expect(resolvedFromGlobal.model).toBe("global-summary-fast")

    const projectExplicit = { summaryModel: "project-summary-override" } as NovelConfig
    const resolvedFromProject = resolveNovelModel(baseLlm, projectExplicit, "summary", {
      providerConfigs: {},
      aiChatModel: "chat-model",
      globalNovelConfig: { summaryModel: "global-summary-fast" },
    })
    expect(resolvedFromProject.model).toBe("project-summary-override")
  })

  it("rebuild_community_summary 成功后清除历史失败章节的 community_summary 告警", async () => {
    const mergeProjectionDelta = vi.fn(async () => new Set<never>())
    const generateCommunitySummaries = vi.fn(async () => undefined)
    const clearUiError = vi.fn()

    const res = await runProjectionRebuildCommunitySummary(
      "/proj",
      {},
      {
        getConfigs: () => ({
          llmConfig: baseLlm,
          novelConfig: { summaryModel: "", extractModel: "" } as NovelConfig,
          providerConfigs: {},
          aiChatModel: "stale-chat",
        }),
        loadProjectNovelConfig: async () => ({ summaryModel: "", extractModel: "" } as NovelConfig),
        loadGlobalConfig: async () => ({ summaryModel: "global-summary-ok" } as NovelConfig),
        listSnapshots: async () => [5],
        loadProjectionLedger: async () => ({
          schemaVersion: "2",
          projections: {},
          chapters: {
            "2": {
              community_summary: {
                projection: "community_summary",
                category: "mutates_existing_non_rebuildable",
                status: "failed",
                updated_at: "2026-12-27T00:00:00Z",
                last_error: "404 model not found",
              },
            },
          },
          auditTrail: [],
        }),
        mergeProjectionDelta,
        generateCommunitySummaries,
        clearUiError,
      },
    )

    expect(res.ok).toBe(true)
    expect(res.rebuilt).toBe(true)
    expect(res.resolvedModel).toBe("global-summary-ok")
    expect(res.clearedChapters).toEqual([2, 5])
    expect(generateCommunitySummaries).toHaveBeenCalledTimes(1)
    expect(mergeProjectionDelta).toHaveBeenCalledTimes(1)
    expect(clearUiError).toHaveBeenCalledTimes(1)
  })
})

describe("Issue #65: post-accept-proposals 列表与 accept/reject/prune 闭环", () => {
  const sampleEntries: PostAcceptProposalEntry[] = [
    {
      id: "prop-1",
      status: "pending_review",
      draftOnly: true,
      createdAt: "2026-12-27T01:00:00Z",
      chapterNumber: 1,
      continuationTrainingRules: [
        {
          id: "tr-1",
          status: "pending",
          pattern: "开头空泛议论",
          directive: "开篇直接切入动作与对话",
          dimension: "pacing",
          confidence: 0.9,
          sourceChapter: 1,
          promotedFrom: "blind_continuation_10ch",
        },
      ],
    },
    {
      id: "prop-2",
      status: "pending_review",
      draftOnly: true,
      createdAt: "2026-12-27T02:00:00Z",
      chapterNumber: 2,
      replanDraft: {
        status: "pending_draft",
        items: [{ chapterNumber: 3, action: "refresh", reason: "状态变更", affectedEntities: ["周守业"] }],
      } as never,
    },
  ]

  it("accept -> reject -> prune 保留已采纳训练规则条目并清理纯已审积压条目", () => {
    const summary = summarizePostAcceptProposalEntry(sampleEntries[0]!)
    expect(summary.trainingRulePendingCount).toBe(1)

    const accepted = applyPostAcceptProposalResolution(sampleEntries, {
      action: "accept",
      ids: ["prop-1"],
    })
    expect(accepted.result.affectedIds).toEqual(["prop-1"])
    expect(accepted.result.pendingCount).toBe(1)

    const rejected = applyPostAcceptProposalResolution(accepted.nextEntries!, {
      action: "reject",
      rejectAllPending: true,
      rejectionReason: "暂不重规划",
    })
    expect(rejected.result.affectedIds).toEqual(["prop-2"])
    expect(rejected.result.pendingCount).toBe(0)

    const pruned = applyPostAcceptProposalResolution(rejected.nextEntries!, {
      action: "prune",
    })
    expect(pruned.result.prunedCount).toBe(1)
    expect(pruned.result.affectedIds).toEqual(["prop-2"])
    expect(pruned.result.preservedAcceptedRuleEntries).toBe(1)
    expect(pruned.nextEntries?.map((e) => e.id)).toEqual(["prop-1"])
  })
})
