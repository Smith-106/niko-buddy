// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * GitHub Issues #50-#53 专项回归测试：
 * - #50: detectTimelineDrift 历史章不误报、upsertTimelineEntry 按章号升序落盘、acceptChapterDraft(force=true) 放行未评审草稿但硬拒 partial；
 * - #51: preserveManualForeshadowingOverlay / preserveManualCharacterOverlay 保护人工/MCP 伏笔与角色状态不被全量重建清空；
 * - #52: collectSnapshotKnownBy 兜底、snapshot.stage_candidate povCharacter 告警、emotion-ledger 跨章陈旧衰减不误熔断；
 * - #53: classifyStaleChapterDrafts 归档已转正章的早期未审草稿同时保护晚于正式章的在写重写草稿。
 */

import { describe, expect, it, vi } from "vitest"
import { detectTimelineDrift, DEFAULT_CONTINUITY_CONFIG } from "@/lib/novel/review/deterministic-continuity-engine"
import { acceptChapterDraft, externalDraftTargetKey, getDraftGateStatus, readDraftChapterNumber } from "@/lib/novel/chapter/draft-manager"
import { classifyStaleChapterDrafts } from "@/lib/novel/chapter/stale-draft-archive"
import {
  preserveManualCharacterOverlay,
  preserveManualForeshadowingOverlay,
} from "@/lib/novel/chapter/chapter-ingest-fold-registry"
import { collectSnapshotKnownBy } from "@/lib/novel/chapter/chapter-ingest-utils"
import { normalizeChapterSnapshot } from "@/lib/novel/chapter/chapter-snapshot-normalize"
import {
  checkEmotionCircuitBreaker,
  computeChapterDecayedNetValue,
  getCircuitBreakerStatus,
  type EmotionLedgerStore,
} from "@/lib/novel/planning/emotion-ledger"
import { collectEmotionHealth } from "./phase3-read-tools-health"
import { runSnapshotStageCandidate } from "./snapshot-staging-tool"
import type { ChapterDraft } from "@/lib/novel/lifecycle-types"
import type { CharacterStateStore } from "@/lib/novel/character/character-state"
import type { ForeshadowingStore } from "@/lib/novel/planning/foreshadowing-tracker"

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "draft_01",
    chapterName: "第31章_旧草稿",
    content: "这是一段完整的测试正文内容，用于验证草稿采纳与归档行为。",
    status: "draft",
    createdAt: 1_000,
    sourceConversationId: "mcp",
    ...overrides,
  }
}

describe("Issues #50-#53 regressions", () => {
  it("#50a: detectTimelineDrift ignores historical chapter events at Ch.31+ while catching current-chapter jumps", () => {
    const events = [
      { ref: "timeline:主线", chapter: 1, referencedChapter: 1 },
      { ref: "timeline:主线", chapter: 18, referencedChapter: 17 },
      { ref: "timeline:主线", chapter: 25, referencedChapter: 25 },
    ]
    const ch31 = detectTimelineDrift(events, 31, DEFAULT_CONTINUITY_CONFIG)
    expect(ch31.filter((f) => f.severity === "critical")).toHaveLength(0)

    const currentJump = detectTimelineDrift(
      [{ ref: "timeline:主线", chapter: 31, referencedChapter: 10 }],
      31,
      DEFAULT_CONTINUITY_CONFIG,
    )
    expect(currentJump).toHaveLength(1)
    expect(currentJump[0]?.severity).toBe("critical")
  })

  it("#50c: acceptChapterDraft with force=true bypasses unassessed gate but still rejects partial drafts", async () => {
    const files = new Map<string, string>()
    const unassessedDraftMd = [
      "---",
      "draft_id: draft_unassessed",
      "chapter_name: \"第31章_风起\"",
      "status: draft",
      "created_at: 1000",
      "source_conversation_id: mcp",
      "adoption_gate: unassessed",
      "---",
      "",
      "完整正文内容，足够通过非空检查。",
    ].join("\n")
    const partialDraftMd = [
      "---",
      "draft_id: draft_partial",
      "chapter_name: \"第31章_风起\"",
      "status: draft",
      "created_at: 1000",
      "partial: true",
      "source_conversation_id: mcp",
      "adoption_gate: partial",
      "---",
      "",
      "截断的半成品正文。",
    ].join("\n")
    files.set("C:/book/.qm-drafts/draft_unassessed.md", unassessedDraftMd)
    files.set("C:/book/.qm-drafts/draft_partial.md", partialDraftMd)

    const deps = {
      fileExists: vi.fn(async (p: string) => files.has(p)),
      readFile: vi.fn(async (p: string) => {
        const val = files.get(p)
        if (val === undefined) throw new Error(`ENOENT: ${p}`)
        return val
      }),
      readFileAsBase64: vi.fn(async (p: string) => {
        const val = files.get(p)
        if (val === undefined) throw new Error(`ENOENT: ${p}`)
        return { base64: Buffer.from(val, "utf8").toString("base64") }
      }),
      writeFilesAtomic: vi.fn(async (pairs: Array<[string, string]>) => {
        for (const [p, content] of pairs) files.set(p, content)
      }),
      createDirectory: vi.fn(async () => undefined),
      listDirectory: vi.fn(async () => []),
      deleteFile: vi.fn(async () => undefined),
      writeFileAtomic: vi.fn(async (p: string, c: string) => {
        files.set(p, c)
      }),
    }

    // Without force: blocked by unassessed gate
    await expect(
      acceptChapterDraft(
        {
          projectPath: "C:/book",
          draftId: "draft_unassessed",
          formalChapterPath: "C:/book/wiki/chapters/第31章_风起.md",
          confirmed: true,
        },
        deps as never,
      ),
    ).rejects.toThrow()

    // With force=true: unassessed non-partial draft succeeds
    const res = await acceptChapterDraft(
      {
        projectPath: "C:/book",
        draftId: "draft_unassessed",
        formalChapterPath: "C:/book/wiki/chapters/第31章_风起.md",
        confirmed: true,
        force: true,
      },
      deps as never,
    )
    expect(res.formalChapterPath).toBe("C:/book/wiki/chapters/第31章_风起.md")
    expect(files.has("C:/book/wiki/chapters/第31章_风起.md")).toBe(true)

    // Partial draft MUST stay blocked even with force=true
    await expect(
      acceptChapterDraft(
        {
          projectPath: "C:/book",
          draftId: "draft_partial",
          formalChapterPath: "C:/book/wiki/chapters/第31章_风起.md",
          confirmed: true,
          force: true,
        },
        deps as never,
      ),
    ).rejects.toThrow()
  })

  it("#51: preserveManualForeshadowingOverlay and preserveManualCharacterOverlay keep MCP/manual items across empty snapshot replay", () => {
    const liveForeshadow: ForeshadowingStore = {
      items: [
        {
          id: "fs-gold-finger",
          name: "青铜古镜",
          description: "主角怀中古镜暗藏灵气",
          status: "planted",
          plantedChapter: 1,
          advancedChapters: [],
          relatedCharacters: ["周守业"],
          relatedEvents: [],
          notes: "MCP 创建",
          source: "mcp",
        },
        {
          id: "fs-legacy-no-source",
          name: "祖传玉简",
          description: "旧版本 MCP 创建（无 source 字段）",
          status: "planted",
          plantedChapter: 2,
          advancedChapters: [],
          relatedCharacters: [],
          relatedEvents: [],
          notes: "",
        },
        {
          id: "fs-3-1",
          name: "被删除快照遗留伏笔",
          description: "来自快照但已不存在于重放",
          status: "planted",
          plantedChapter: 3,
          advancedChapters: [],
          relatedCharacters: [],
          relatedEvents: [],
          notes: "",
        },
      ],
      lastUpdated: "2026-12-27T00:00:00Z",
    }
    const replayedForeshadow: ForeshadowingStore = { items: [], lastUpdated: "" }
    const mergedForeshadow = preserveManualForeshadowingOverlay(liveForeshadow, replayedForeshadow)
    expect(mergedForeshadow.items.map((i) => i.id)).toEqual(["fs-gold-finger", "fs-legacy-no-source"])

    const liveChars: CharacterStateStore = {
      characters: [
        {
          characterName: "周守业",
          currentLocation: "青石镇",
          status: "炼气三层",
          equipment: ["玄铁剑"],
          abilities: ["引气诀"],
          relationships: { 林师兄: "同门" },
          lastUpdatedChapter: 5,
          lastUpdatedAt: "2026-12-27",
          source: "mcp",
        },
        {
          characterName: "临时漂移角色",
          currentLocation: "",
          status: "异常",
          equipment: [],
          abilities: [],
          relationships: {},
          lastUpdatedChapter: 1,
          lastUpdatedAt: "",
        },
      ],
      lastUpdated: "2026-12-27T00:00:00Z",
    }
    const replayedChars: CharacterStateStore = { characters: [], lastUpdated: "" }
    const mergedChars = preserveManualCharacterOverlay(liveChars, replayedChars)
    expect(mergedChars.characters.map((c) => c.characterName)).toEqual(["周守业"])
  })

  it("#52a: collectSnapshotKnownBy handles object characters and falls back to characterStateChanges; snapshot.stage_candidate warns when povCharacter missing", async () => {
    const known = collectSnapshotKnownBy({
      characters: [{ name: "周守业" }, "林师兄"],
      characterStateChanges: ["苏掌柜：交付灵石", { characterName: "钱长老" }],
    })
    expect(known).toEqual(["周守业", "林师兄", "苏掌柜", "钱长老"])

    const norm = normalizeChapterSnapshot({
      chapterNumber: 1,
      summary: "摘要",
      characters: [{ name: "周守业" }],
      presentCharacters: ["周守业", "林师兄"],
    })
    expect(norm?.characters).toEqual(["周守业"])
    expect(norm?.presentCharacters).toEqual(["周守业", "林师兄"])

    const staged = await runSnapshotStageCandidate(
      "/proj",
      { chapterNumber: 1, snapshot: { summary: "第1章摘要", characters: ["周守业"] } },
      {
        createDirectory: vi.fn(async () => undefined),
        writeFileAtomic: vi.fn(async () => undefined),
      },
    )
    expect(staged.staged).toBe(true)
    expect(Array.isArray(staged.warnings)).toBe(true)
    expect((staged.warnings as string[])[0]).toContain("povCharacter")
  })

  it("#52c: stale Ch.1 negative emotion debt decays by Ch.30 and no longer trips P0 circuit breaker", () => {
    const staleLedger: EmotionLedgerStore = {
      entries: [
        {
          characterName: "周守业",
          valence: -0.8,
          arousal: 0.6,
          dominance: -0.7,
          netValue: -3.2,
          lastUpdatedChapter: 1,
          history: [{ chapter: 1, delta: -2.8, reason: "pressure" }],
        },
      ],
      lastUpdated: "2026-12-01T00:00:00Z",
    }
    // Recent chapter (Ch.3, gap=2 <= 5): still trips
    expect(checkEmotionCircuitBreaker(staleLedger, -2, 3).tripped).toBe(true)
    // Far later chapter (Ch.30, gap=29): decayed near 0, no P0 false alarm
    const decayed = computeChapterDecayedNetValue(staleLedger.entries[0]!, 30)
    expect(Math.abs(decayed)).toBeLessThan(0.2)
    expect(checkEmotionCircuitBreaker(staleLedger, -2, 30).tripped).toBe(false)
    expect(getCircuitBreakerStatus(staleLedger, -2, 30).status).toBe("open")

    const buckets: Parameters<typeof collectEmotionHealth>[7] = {
      p0Triggers: [],
      p1Triggers: [],
      p2Triggers: [],
      degradedSignals: [],
    }
    const health = collectEmotionHealth(
      staleLedger,
      { beats: [], lastUpdated: "" },
      false,
      () => true,
      -2,
      5,
      false,
      buckets,
      30,
    )
    expect(health.breakerTripped).toBe(false)
    expect(buckets.p0Triggers).toEqual([])
  })

  it("#53: classifyStaleChapterDrafts archives obsolete unreviewed drafts for formal chapters while protecting active rewrites newer than formal adoption", () => {
    const drafts: ChapterDraft[] = [
      makeDraft({ id: "ch1_old_unreviewed", chapterName: "第1章_开篇", createdAt: 1_000, adoptionGate: { status: "unassessed" } }),
      makeDraft({ id: "ch1_saved_formal", chapterName: "第1章_开篇", status: "saved", createdAt: 2_000 }),
      makeDraft({ id: "ch1_new_rewrite", chapterName: "第1章_开篇", createdAt: 3_000, adoptionGate: { status: "unassessed" } }),
      makeDraft({ id: "ch2_old_unreviewed", chapterName: "第2章_入宗", createdAt: 1_000, adoptionGate: { status: "unassessed" } }),
      makeDraft({ id: "ch2_saved_formal", chapterName: "第2章_入宗", status: "saved", createdAt: 2_000 }),
    ]
    const classified = classifyStaleChapterDrafts(
      "C:/book",
      drafts,
      {
        keepLatestPerChapter: 1,
        formalChapterNumbers: new Set([1, 2]),
        archiveUnreviewedForFormalChapters: true,
      },
      {
        getTargetKey: externalDraftTargetKey,
        getGateStatus: getDraftGateStatus,
        readChapterNumber: readDraftChapterNumber,
      },
    )
    expect(classified.toArchive.map((i) => i.draft.id).sort()).toEqual([
      "ch1_old_unreviewed",
      "ch2_old_unreviewed",
    ])
    expect(classified.kept.map((d) => d.id)).toEqual(["ch1_new_rewrite"])
  })

  it("#201.4: preserveManualOverlay rejects snapshot-only characters and downgrades death/resolution on rollback", () => {
    const liveChars: CharacterStateStore = {
      characters: [
        {
          characterName: "已删章路人",
          currentLocation: "黑风谷",
          status: "登场",
          equipment: ["木棍"],
          abilities: ["疾走"],
          relationships: { 主角: "偶遇" },
          lastUpdatedChapter: 5,
          lastUpdatedAt: "2026-12-29",
        },
        {
          characterName: "林师兄",
          currentLocation: "宗门",
          status: "战死",
          equipment: [],
          abilities: [],
          relationships: {},
          lastUpdatedChapter: 5,
          lastUpdatedAt: "2026-12-29",
          source: "mcp",
          isAlive: false,
          deathChapter: 5,
        },
      ],
      lastUpdated: "2026-12-29T00:00:00Z",
    }
    const replayedChars: CharacterStateStore = {
      characters: [
        {
          characterName: "林师兄",
          currentLocation: "宗门",
          status: "巡山",
          equipment: [],
          abilities: [],
          relationships: {},
          lastUpdatedChapter: 4,
          lastUpdatedAt: "2026-12-29",
        },
      ],
      lastUpdated: "2026-12-29T00:00:00Z",
    }
    const mergedChars = preserveManualCharacterOverlay(liveChars, replayedChars, [
      { chapterNumber: 4 } as unknown as import("../novel/chapter/chapter-ingest").ChapterSnapshot,
    ])
    // 无显式 manual/mcp 的已删章路人不再被启发式保活
    expect(mergedChars.characters.map((c) => c.characterName)).toEqual(["林师兄"])
    // 第 5 章被删/回滚后，林师兄恢复存活且清除 deathChapter
    expect(mergedChars.characters[0]?.isAlive).toBe(true)
    expect(mergedChars.characters[0]?.deathChapter).toBeUndefined()

    const liveForeshadow: ForeshadowingStore = {
      items: [
        {
          id: "fs-mcp-1",
          name: "古镜秘纹",
          description: "开篇埋设",
          status: "resolved",
          plantedChapter: 1,
          advancedChapters: [3],
          resolvedChapter: 5,
          relatedCharacters: [],
          relatedEvents: [],
          notes: "",
          source: "mcp",
        },
      ],
      lastUpdated: "2026-12-29T00:00:00Z",
    }
    const replayedForeshadow: ForeshadowingStore = {
      items: [
        {
          id: "fs-mcp-1",
          name: "古镜秘纹",
          description: "开篇埋设",
          status: "advanced",
          plantedChapter: 1,
          advancedChapters: [3],
          relatedCharacters: [],
          relatedEvents: [],
          notes: "",
        },
      ],
      lastUpdated: "2026-12-29T00:00:00Z",
    }
    const mergedFs = preserveManualForeshadowingOverlay(liveForeshadow, replayedForeshadow, [
      { chapterNumber: 1 } as unknown as import("../novel/chapter/chapter-ingest").ChapterSnapshot,
      { chapterNumber: 3 } as unknown as import("../novel/chapter/chapter-ingest").ChapterSnapshot,
    ])
    expect(mergedFs.items[0]?.status).toBe("advanced")
    expect(mergedFs.items[0]?.resolvedChapter).toBeUndefined()
  })
})
