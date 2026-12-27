// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { SubplotBoardStore } from "@/lib/novel/canon"
import { EMOTION_CB_THRESHOLD } from "@/lib/novel/chapter"
import type { EmotionLedgerStore, EmotionalArcStore } from "@/lib/novel/character"
import type { ChapterDraft, NovelSessionStatus } from "@/lib/novel/control-plane"
import type { OutlineModel } from "@/lib/novel/director"
import type { ForeshadowingStore } from "@/lib/novel/memory"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import type { NovelReviewResult } from "@/lib/novel/review"
import {
  LONGFORM_HEALTH_SECTIONS,
  runAuditLongformHealth,
  runDraftDiff,
  type AuditLongformHealthDeps,
  type DraftDiffDeps,
} from "./phase3-read-tools"

function makeDraft(overrides: Partial<ChapterDraft> & { id: string; content: string }): ChapterDraft {
  return {
    chapterName: "第3章",
    status: "draft",
    createdAt: 1700000000000,
    revisionRound: 0,
    ...overrides,
  }
}

describe("phase3-read-tools: draft.diff", () => {
  const baseDeps = (
    drafts: ChapterDraft[],
    chapters: Array<{ name: string; path: string }> = [],
    files: Record<string, string> = {},
  ): Partial<DraftDiffDeps> => ({
    listDrafts: async () => drafts,
    listChapters: async () => chapters,
    readFileText: async (path: string) => {
      if (path in files) return files[path]!
      throw new Error(`ENOENT: ${path}`)
    },
  })

  it("validates projectPath, object params, unknown keys, bounds, and Mode 1 vs Mode 2 mutual exclusion 1:1 with Rust", async () => {
    await expect(runDraftDiff("", { draftId: "d1" })).rejects.toThrow("需要已打开的项目")
    await expect(runDraftDiff("/proj", [] as never)).rejects.toThrow("params 必须是对象")
    await expect(runDraftDiff("/proj", { draftId: "d1", unknownKey: 1 })).rejects.toThrow("参数未知")
    await expect(runDraftDiff("/proj", {})).rejects.toThrow("必须提供")

    // Invalid draftId format / traversal
    await expect(runDraftDiff("/proj", { draftId: "../evil" })).rejects.toThrow("draftId 非法")
    await expect(runDraftDiff("/proj", { baseDraftId: "ok", targetDraftId: "bad id" })).rejects.toThrow(
      "targetDraftId 非法",
    )

    // Mode 1 requires both baseDraftId and targetDraftId
    await expect(runDraftDiff("/proj", { baseDraftId: "d1" })).rejects.toThrow("必须同时提供")
    await expect(runDraftDiff("/proj", { targetDraftId: "d2" })).rejects.toThrow("必须同时提供")

    // Mode 1 forbids draftId, chapterNumber, compareToFormal=true
    await expect(
      runDraftDiff("/proj", { baseDraftId: "d1", targetDraftId: "d2", draftId: "d3" }),
    ).rejects.toThrow("互斥")
    await expect(
      runDraftDiff("/proj", { baseDraftId: "d1", targetDraftId: "d2", chapterNumber: 3 }),
    ).rejects.toThrow("不得传入 chapterNumber")
    await expect(
      runDraftDiff("/proj", { baseDraftId: "d1", targetDraftId: "d2", compareToFormal: true }),
    ).rejects.toThrow("不得设置 compareToFormal: true")

    // Mode 2 forbids compareToFormal=false
    await expect(runDraftDiff("/proj", { draftId: "d1", compareToFormal: false })).rejects.toThrow(
      "不得设置 compareToFormal: false",
    )

    // Numeric range checks
    await expect(runDraftDiff("/proj", { draftId: "d1", chapterNumber: 0 })).rejects.toThrow("1..100000")
    await expect(runDraftDiff("/proj", { draftId: "d1", contextLines: 11 })).rejects.toThrow("0..10")
    await expect(runDraftDiff("/proj", { draftId: "d1", maxHunks: 0 })).rejects.toThrow("1..200")
    await expect(runDraftDiff("/proj", { draftId: "d1", maxChars: 499 })).rejects.toThrow("500..50000")
    await expect(runDraftDiff("/proj", { draftId: "d1", maxChars: 50001 })).rejects.toThrow("500..50000")
    await expect(runDraftDiff("/proj", { draftId: "d1", compareToFormal: "true" as never })).rejects.toThrow(
      "必须是 boolean",
    )
  })

  it("computes Myers draft-vs-draft unified diff with byte-identical computeCheckpointDigest SHA-256 parity", async () => {
    const d1 = makeDraft({
      id: "draft_v1",
      content: "第一段：雨夜祠堂。\n第二段：门缝冷光。\n第三段：主角推门而入。\n第四段：结尾。",
      revisionRound: 0,
    })
    const d2 = makeDraft({
      id: "draft_v2",
      content: "第一段：雨夜祠堂。\n第二段：门缝里渗出一线冷光。\n第三段：主角握紧旧钥匙推门而入。\n第四段：结尾。",
      revisionRound: 1,
    })

    const res = await runDraftDiff(
      "/proj",
      { baseDraftId: "draft_v1", targetDraftId: "draft_v2", compareToFormal: false, contextLines: 1 },
      baseDeps([d1, d2]),
    )

    expect(res.mode).toBe("draft_vs_draft")
    expect(res.algorithm).toBe("myers")
    expect(res.identical).toBe(false)
    expect(res.baseSha256).toBe(await computeCheckpointDigest(d1.content))
    expect(res.targetSha256).toBe(await computeCheckpointDigest(d2.content))
    expect(res.base.sha256).toBe(res.baseSha256)
    expect(res.target.sha256).toBe(res.targetSha256)
    expect(res.stats.addedLines).toBe(2)
    expect(res.stats.removedLines).toBe(2)
    expect(res.stats.unchangedLines).toBe(2)
    expect(res.hunks).toHaveLength(1)
    expect(res.hunks[0]!.header).toBe("@@ -1,4 +1,4 @@")
    expect(res.unifiedDiff).toContain("-第二段：门缝冷光。")
    expect(res.unifiedDiff).toContain("+第二段：门缝里渗出一线冷光。")
    expect(res.truncated).toBe(false)
    expect(res.truncatedReason).toBeNull()
    expect(res.meta).toEqual({ readOnly: true, llmCalls: 0, diskWrites: 0 })
  })

  it("compares draft vs formal chapter with YAML frontmatter stripped, and handles missing formal chapter cleanly without throwing", async () => {
    const draft = makeDraft({
      id: "draft_ch3",
      chapterName: "第3章",
      content: "第一行\n修订后的第二行\n第三行",
    })
    const formalRaw = "---\ntitle: 第3章\nchapter_number: 3\nstatus: final\n---\n\n第一行\n原始第二行\n第三行"
    const formalPath = "/proj/wiki/chapters/chapter-003.md"

    const withFormal = await runDraftDiff(
      "/proj",
      { draftId: "draft_ch3", compareToFormal: true },
      baseDeps([draft], [{ name: "chapter-003.md", path: formalPath }], { [formalPath]: formalRaw }),
    )

    expect(withFormal.mode).toBe("draft_vs_formal")
    expect(withFormal.base.kind).toBe("formal")
    expect(withFormal.base.exists).toBe(true)
    expect(withFormal.base.sha256).toBe(await computeCheckpointDigest("第一行\n原始第二行\n第三行"))
    expect(withFormal.unifiedDiff).not.toContain("chapter_number: 3")
    expect(withFormal.unifiedDiff).toContain("-原始第二行")
    expect(withFormal.unifiedDiff).toContain("+修订后的第二行")

    // Missing formal chapter -> base.exists = false against "" (no throw)
    const withoutFormal = await runDraftDiff(
      "/proj",
      { draftId: "draft_ch3", chapterNumber: 9 },
      baseDeps([draft], [], {}),
    )
    expect(withoutFormal.base.kind).toBe("formal")
    expect(withoutFormal.base.exists).toBe(false)
    expect(withoutFormal.base.chapterNumber).toBe(9)
    expect(withoutFormal.baseSha256).toBe(await computeCheckpointDigest(""))
    expect(withoutFormal.stats.addedLines).toBe(3)
    expect(withoutFormal.stats.removedLines).toBe(0)
    expect(withoutFormal.identical).toBe(false)
  })

  it("falls back to line_index_fallback when remOld * remNew exceeds myersCellLimit, and truncates honestly by maxHunks / maxChars", async () => {
    const oldLines = Array.from({ length: 40 }, (_, i) => `old-line-${i + 1}`)
    const newLines = Array.from({ length: 40 }, (_, i) => (i % 4 === 0 ? `new-line-${i + 1}` : `old-line-${i + 1}`))
    const d1 = makeDraft({ id: "d1", content: oldLines.join("\n") })
    const d2 = makeDraft({ id: "d2", content: newLines.join("\n") })

    // Force fallback via injected small cell limit
    const fallbackRes = await runDraftDiff(
      "/proj",
      { baseDraftId: "d1", targetDraftId: "d2", contextLines: 0 },
      { ...baseDeps([d1, d2]), myersCellLimit: 10 },
    )
    expect(fallbackRes.algorithm).toBe("line_index_fallback")
    expect(fallbackRes.stats.addedLines).toBe(10)
    expect(fallbackRes.stats.removedLines).toBe(10)

    // Bound by maxHunks
    const hunkLimited = await runDraftDiff(
      "/proj",
      { baseDraftId: "d1", targetDraftId: "d2", contextLines: 0, maxHunks: 3 },
      baseDeps([d1, d2]),
    )
    expect(hunkLimited.stats.totalHunks).toBe(10)
    expect(hunkLimited.stats.returnedHunks).toBe(3)
    expect(hunkLimited.truncated).toBe(true)
    expect(hunkLimited.truncatedReason).toBe("max_hunks_exceeded")

    // Bound by maxChars (even on single huge hunk)
    const big1 = makeDraft({ id: "big1", content: Array.from({ length: 30 }, (_, i) => `A${i}-${"甲".repeat(30)}`).join("\n") })
    const big2 = makeDraft({ id: "big2", content: Array.from({ length: 30 }, (_, i) => `B${i}-${"乙".repeat(30)}`).join("\n") })
    const charLimited = await runDraftDiff(
      "/proj",
      { baseDraftId: "big1", targetDraftId: "big2", maxChars: 500 },
      baseDeps([big1, big2]),
    )
    expect(charLimited.truncated).toBe(true)
    expect(charLimited.truncatedReason).toBe("max_chars_exceeded")
    expect(charLimited.unifiedDiff.length).toBeLessThanOrEqual(500)
  })
})

describe("phase3-read-tools: audit.longform_health", () => {
  function emptyDeps(overrides: Partial<AuditLongformHealthDeps> = {}): Partial<AuditLongformHealthDeps> {
    return {
      loadForeshadowing: async (): Promise<ForeshadowingStore> => ({ items: [], lastUpdated: "" }),
      loadStatus: async (): Promise<NovelSessionStatus | null> => null,
      loadSubplotBoard: async (): Promise<SubplotBoardStore> => ({ items: [], lastUpdated: "" }),
      loadEmotionLedger: async (): Promise<EmotionLedgerStore> => ({ entries: [], lastUpdated: "" }),
      loadEmotionalArcs: async (): Promise<EmotionalArcStore> => ({ beats: [], lastUpdated: "" }),
      listDrafts: async (): Promise<ChapterDraft[]> => [],
      listChapters: async () => [],
      loadOutlineModel: async () => ({ model: null }),
      runContinuityPreflight: vi.fn(async () => [] as NovelReviewResult[]),
      ...overrides,
    }
  }

  it("validates all parameters 1:1 with Rust tools.rs (ranges, mutual exclusion, sections enum, finite threshold)", async () => {
    await expect(runAuditLongformHealth("", {})).rejects.toThrow("需要已打开的项目")
    await expect(runAuditLongformHealth("/proj", { unknownField: 1 })).rejects.toThrow("参数未知")
    await expect(runAuditLongformHealth("/proj", { volume: 1, chapterStart: 1 })).rejects.toThrow("互斥")
    await expect(runAuditLongformHealth("/proj", { volume: 1, chapterEnd: 5 })).rejects.toThrow("互斥")
    await expect(runAuditLongformHealth("/proj", { chapterStart: 10, chapterEnd: 5 })).rejects.toThrow("不能大于")
    await expect(runAuditLongformHealth("/proj", { volume: 0 })).rejects.toThrow("1..1000")
    await expect(runAuditLongformHealth("/proj", { sections: [] })).rejects.toThrow("不能为空数组")
    await expect(runAuditLongformHealth("/proj", { sections: ["invalid"] })).rejects.toThrow("sections[0]")
    await expect(runAuditLongformHealth("/proj", { sections: ["emotion", "drafts", "a", "b", "c", "d"] })).rejects.toThrow(
      "最多包含 5 项",
    )
    await expect(runAuditLongformHealth("/proj", { topK: 51 })).rejects.toThrow("1..50")
    await expect(runAuditLongformHealth("/proj", { includeDetails: "yes" as never })).rejects.toThrow("必须是 boolean")
    await expect(runAuditLongformHealth("/proj", { emotionBreakerThreshold: 0.1 })).rejects.toThrow("-10..0")
    await expect(runAuditLongformHealth("/proj", { emotionBreakerThreshold: -10.5 })).rejects.toThrow("-10..0")
    await expect(runAuditLongformHealth("/proj", { emotionBreakerThreshold: Number.NaN })).rejects.toThrow("有限数字")
  })

  it("runs strictly readOnly continuity preflight, computes healthy baseline, and enforces P0 > P1 > P2 overallStatus", async () => {
    const preflightSpy = vi.fn(async () => [] as NovelReviewResult[])
    const healthy = await runAuditLongformHealth(
      "/proj",
      { currentChapter: 10 },
      emptyDeps({ runContinuityPreflight: preflightSpy }),
    )
    expect(healthy.overallStatus).toBe("healthy")
    expect(healthy.sectionsRequested).toEqual([...LONGFORM_HEALTH_SECTIONS])
    expect(healthy.emotionBreakerThreshold).toBe(EMOTION_CB_THRESHOLD)
    expect(healthy.degradedSignals).toEqual([])
    expect(healthy.meta).toEqual({ readOnly: true, llmCalls: 0, diskWrites: 0 })
    expect(preflightSpy).toHaveBeenCalledWith("/proj", 10, {
      readOnly: true,
      includeNonBlockingAudit: true,
    })

    // P0 canon risk error forces overallStatus = "at_risk"
    const p0Res = await runAuditLongformHealth(
      "/proj",
      { currentChapter: 12, sections: ["canonRisk"], includeDetails: true },
      emptyDeps({
        runContinuityPreflight: async () => [
          {
            severity: "error",
            type: "consistency_mechanical",
            message: "死亡角色在第12章再次活跃",
            evidence: "character:老周",
            relatedMemory: "character-states.json",
            suggestion: "修正出场人物",
            continuityMeta: { subtype: "dead_character_state", ref: "character:老周", chapter: 12 },
          },
        ],
      }),
    )
    expect(p0Res.overallStatus).toBe("at_risk")
    expect(p0Res.sections.canonRisk?.p0Blocked).toBe(true)
    expect(p0Res.sections.canonRisk?.errorCount).toBe(1)
    expect(p0Res.sections.canonRisk?.topFindings[0]?.evidence).toBe("character:老周")
    expect(p0Res.sections.foreshadowing).toBeUndefined()
  })

  it("aggregates all 5 sections with volume/chapter filtering, topK, includeDetails, and custom emotionBreakerThreshold", async () => {
    const outlineModel: OutlineModel = {
      schemaVersion: 2,
      updatedAt: "2026-11-27T00:00:00Z",
      volumes: [
        {
          number: 1,
          title: "第一卷",
          arc: "起",
          chapters: [
            { id: "v01c001", volume: 1, chapter: 1, title: "第一章", pov: "", arc: "", entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "", scenes: [], emotion: "" }, updatedAt: "" },
            { id: "v01c002", volume: 1, chapter: 2, title: "第二章", pov: "", arc: "", entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "", scenes: [], emotion: "" }, updatedAt: "" },
          ],
        },
        {
          number: 2,
          title: "第二卷",
          arc: "承",
          chapters: [
            { id: "v02c010", volume: 2, chapter: 10, title: "第十章", pov: "", arc: "", entities: [], foreshadow: { plant: [], payoff: [] }, constraints: [], prose: { goal: "", scenes: [], emotion: "" }, updatedAt: "" },
          ],
        },
      ],
    }

    const res = await runAuditLongformHealth(
      "/proj",
      {
        currentChapter: 15,
        volume: 1,
        topK: 1,
        includeDetails: true,
        emotionBreakerThreshold: -0.4,
      },
      emptyDeps({
        loadOutlineModel: async () => ({ model: outlineModel }),
        loadForeshadowing: async () => ({
          lastUpdated: "",
          items: [
            { id: "f1", name: "旧钥匙", description: "第1章埋设", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
            { id: "f2", name: "二卷线索", description: "第10章埋设", status: "planted", plantedChapter: 10, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
          ],
        }),
        loadEmotionLedger: async () => ({
          lastUpdated: "",
          entries: [
            { characterName: "沈鸢", valence: -0.5, arousal: -0.4, dominance: -0.4, netValue: -0.5, lastUpdatedChapter: 2, history: [{ chapter: 2, delta: -0.5, reason: "受挫" }] },
            { characterName: "二卷反派", valence: -0.9, arousal: -0.9, dominance: -0.9, netValue: -0.9, lastUpdatedChapter: 10, history: [{ chapter: 10, delta: -0.9, reason: "重创" }] },
          ],
        }),
        loadEmotionalArcs: async () => ({
          lastUpdated: "",
          beats: [
            { character: "沈鸢", chapterNumber: 2, emotion: "哀", intensity: 0.8, trigger: "失利", notes: "" },
            { character: "二卷反派", chapterNumber: 10, emotion: "怒", intensity: 0.9, trigger: "反噬", notes: "" },
          ],
        }),
        loadSubplotBoard: async () => ({
          lastUpdated: "",
          items: [
            { id: "s1", title: "族谱暗线", status: "active", startChapter: 1, lastSeenChapter: 2, targetResolutionChapter: 8, relatedCharacters: ["沈鸢"], summary: "追查缺页", progress: [], notes: "" },
          ],
        }),
        listDrafts: async () => [
          makeDraft({ id: "d_v1", chapterName: "第2章", content: "草稿正文", partial: true }),
          makeDraft({ id: "d_v2", chapterName: "第10章", content: "二卷草稿" }),
        ],
      }),
    )

    expect(res.scope).toEqual({ volume: 1, chapterStart: null, chapterEnd: null, matchedChapters: 2 })
    // Volume 1 excludes chapter 10 items
    expect(res.sections.foreshadowing?.total).toBe(1)
    expect(res.sections.foreshadowing?.criticalCount).toBe(1)
    expect(res.sections.foreshadowing?.topItems).toHaveLength(1)
    expect(res.sections.foreshadowing?.topItems[0]?.description).toBe("第1章埋设")
    expect(res.sections.emotion?.trackedCharacters).toBe(1)
    expect(res.sections.emotion?.breakerTripped).toBe(true) // -0.5 < -0.4
    expect(res.sections.emotion?.recentArcBeats).toHaveLength(1)
    expect(res.sections.chaseDebt?.overdueSubplots).toBe(1)
    expect(res.sections.drafts?.activeDrafts).toBe(1)
    expect(res.sections.drafts?.partialCount).toBe(1)
    expect(res.overallStatus).toBe("at_risk")
  })

  it("captures per-source errors cleanly into degradedSignals without crashing and downgrades overallStatus to watch", async () => {
    const res = await runAuditLongformHealth(
      "/proj",
      { currentChapter: 5 },
      emptyDeps({
        loadForeshadowing: async () => {
          throw new Error("foreshadowing corrupt JSON")
        },
        loadEmotionLedger: async () => {
          throw new Error("emotion disk read failed")
        },
        runContinuityPreflight: async () => [
          {
            severity: "warning",
            type: "consistency_mechanical",
            message: "连续性引擎执行异常",
            evidence: "engine_error",
            relatedMemory: "",
            suggestion: "",
          },
        ],
      }),
    )

    expect(res.overallStatus).toBe("watch")
    expect(res.degradedSignals).toHaveLength(3)
    expect(res.degradedSignals.map((d) => d.source)).toEqual([
      "foreshadowingTracker",
      "emotionLedger",
      "engine_error",
    ])
  })

  it("tolerates explicit null on optional fields (1:1 parity with Rust tools.rs) while rejecting unknown null keys and all-null draft.diff", async () => {
    const draft = makeDraft({
      id: "draft_null_test",
      chapterName: "第3章 雨夜",
      content: "第一行\n第二行",
    })
    const diffRes = await runDraftDiff(
      "/proj",
      {
        draftId: "draft_null_test",
        baseDraftId: null,
        targetDraftId: null,
        chapterNumber: null,
        compareToFormal: null,
        contextLines: null,
        maxHunks: null,
        maxChars: null,
      },
      {
        listDrafts: async () => [draft],
        listChapters: async () => [],
        readFileText: async () => "",
      },
    )
    expect(diffRes.mode).toBe("draft_vs_formal")
    expect(diffRes.target.draftId).toBe("draft_null_test")

    await expect(
      runDraftDiff("/proj", { draftId: null, baseDraftId: null, targetDraftId: null }),
    ).rejects.toThrow("draft.diff")

    await expect(
      runDraftDiff("/proj", { draftId: "draft_null_test", unknownKey: null }),
    ).rejects.toThrow("未知")

    const healthRes = await runAuditLongformHealth(
      "/proj",
      {
        currentChapter: null,
        chapterStart: null,
        chapterEnd: null,
        volume: null,
        sections: null,
        topK: null,
        includeDetails: null,
        emotionBreakerThreshold: null,
      },
      emptyDeps(),
    )
    expect(healthRes.overallStatus).toBe("healthy")
    expect(Object.keys(healthRes.sections).sort()).toEqual([
      "canonRisk",
      "chaseDebt",
      "drafts",
      "emotion",
      "foreshadowing",
    ])

    await expect(
      runAuditLongformHealth("/proj", { unknownExtra: null }, emptyDeps()),
    ).rejects.toThrow("未知")
  })

  it("audit.longform_health 覆盖默认 currentChapter 推导、全区聚合信号、排序及异常降级", async () => {
    const mockStatus: NovelSessionStatus = {
      schema_version: "1",
      session_id: "sess-health-1",
      source: "deep_chapter_generation",
      created_at: "2026-12-06T00:00:00Z",
      updated_at: "2026-12-06T00:00:00Z",
      status: "running",
      active_step_index: null,
      current_task: {
        task_id: "t-1",
        conversation_id: "conv-1",
        user_request: "写作",
        chapter_number: 6,
        checkpoint_stage: "started",
        status: "running",
      },
      draft: {
        draft_id: "d-cur",
        file_path: ".qm-drafts/ch6.md",
        draft_status: "ready",
        updated_at: "2026-12-06T00:00:00Z",
      },
      decision_gates: {
        consistency: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        anti_ai: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        quality: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
        overall: "pending",
      },
      evidence_refs: [],
      chase_debt: {
        debts: [
          {
            id: "debt-over",
            debt_type: "hook_strength",
            original_amount: 10,
            current_amount: 15,
            interest_rate: 0.2,
            source_chapter: 2,
            due_chapter: 4,
            status: "overdue",
            ref: "metric-hook",
          },
          {
            id: "debt-act",
            debt_type: "micropayoff",
            original_amount: 6,
            current_amount: 8,
            interest_rate: 0.1,
            source_chapter: 5,
            due_chapter: 9,
            status: "active",
          },
          {
            id: "debt-paid",
            debt_type: "coolpoint",
            original_amount: 4,
            current_amount: 0,
            interest_rate: 0,
            source_chapter: 1,
            due_chapter: 3,
            status: "paid",
          },
        ],
        debt_events: [],
        updated_at: "2026-12-06T00:00:00Z",
      },
    }

    const richRes = await runAuditLongformHealth(
      "/proj",
      { includeDetails: true },
      emptyDeps({
        listChapters: async () => [
          { name: "chapter-004.md", path: "/proj/chapters/chapter-004.md" },
          { name: "draft-note.md", path: "/proj/chapters/draft-note.md" },
        ],
        loadStatus: async () => mockStatus,
        loadForeshadowing: async () => ({
          lastUpdated: "2026-12-06T00:00:00Z",
          items: [
            {
              id: "fs-w1",
              name: "警告伏笔B",
              description: "描述",
              status: "planted",
              plantedChapter: 3,
              advancedChapters: [],
              relatedCharacters: ["林晚"],
              relatedEvents: [],
              notes: "",
            },
            {
              id: "fs-w2",
              name: "警告伏笔A",
              description: "描述",
              status: "planted",
              plantedChapter: 2,
              advancedChapters: [],
              relatedCharacters: ["陈砚"],
              relatedEvents: [],
              notes: "",
            },
          ],
        }),
        loadSubplotBoard: async () => ({
          lastUpdated: "2026-12-06T00:00:00Z",
          items: [
            {
              id: "sub-dormant",
              title: "休眠逾期线",
              status: "active",
              startChapter: 1,
              lastSeenChapter: 1,
              targetResolutionChapter: 5,
              relatedCharacters: ["林晚"],
              summary: "支线",
              progress: [],
              notes: "",
            },
            {
              id: "sub-paused",
              title: "暂停线",
              status: "paused",
              startChapter: 2,
              relatedCharacters: [],
              summary: "暂停",
              progress: [],
              notes: "",
            },
            {
              id: "sub-res",
              title: "完结线",
              status: "resolved",
              startChapter: 1,
              resolvedChapter: 4,
              relatedCharacters: [],
              summary: "已结",
              progress: [],
              notes: "",
            },
          ],
        }),
        loadEmotionLedger: async () => ({
          lastUpdated: "2026-12-06T00:00:00Z",
          entries: [
            {
              characterName: "林晚",
              netValue: -3.2,
              valence: -0.7,
              arousal: 0.5,
              dominance: -0.3,
              lastUpdatedChapter: 6,
              history: [{ chapter: 6, delta: -1.5, reason: "重创" }],
            },
          ],
        }),
        loadEmotionalArcs: async () => ({
          lastUpdated: "2026-12-06T00:00:00Z",
          beats: [
            { character: "陈砚", chapterNumber: 5, emotion: "怒", intensity: 0.7, trigger: "背叛", notes: "" },
            { character: "林晚", chapterNumber: 6, emotion: "决意", intensity: 0.9, trigger: "立誓", notes: "" },
          ],
        }),
        listDrafts: async () => [
          {
            id: "dr-blk",
            chapterName: "第7章：草稿",
            content: "正文",
            createdAt: 100,
            status: "draft",
            adoptionGate: { status: "blocked" },
          },
          {
            id: "dr-un",
            chapterName: "第6章：未审",
            content: "正文",
            createdAt: 200,
            status: "draft",
            adoptionGate: { status: "unassessed" },
          },
          {
            id: "dr-man",
            chapterName: "第5章：人工",
            content: "正文",
            createdAt: 300,
            status: "draft",
            adoptionGate: { status: "manual_review" },
          },
        ],
        runContinuityPreflight: vi.fn(async () => [
          {
            severity: "info" as const,
            type: "canon_note",
            message: "提示信息",
            evidence: "ev0",
            relatedMemory: "m0",
            suggestion: "s0",
          },
          {
            severity: "warning" as const,
            type: "canon_warn",
            message: "第6章存在时态偏移",
            evidence: "ev1",
            relatedMemory: "m1",
            suggestion: "s1",
          },
          {
            severity: "error" as const,
            type: "canon_err",
            message: "第6章死亡角色重现",
            evidence: "ev2",
            relatedMemory: "m2",
            suggestion: "s2",
          },
        ]),
      }),
    )
    expect(richRes.currentChapter).toBe(7)
    expect(richRes.overallStatus).toBe("at_risk")

    const volumeMissingRes = await runAuditLongformHealth(
      "/proj",
      { volume: 2, sections: ["canonRisk"] },
      emptyDeps({
        listChapters: async () => {
          throw new Error("chapters err")
        },
        loadOutlineModel: async () => ({ model: null }),
        runContinuityPreflight: vi.fn(async () => {
          throw new Error("preflight err")
        }),
      }),
    )
    expect(volumeMissingRes.degradedSignals.length).toBeGreaterThanOrEqual(2)

    const watchWindowRes = await runAuditLongformHealth(
      "/proj",
      { chapterStart: 1, chapterEnd: 6, emotionBreakerThreshold: -2.0 },
      emptyDeps({
        loadForeshadowing: async () => ({
          lastUpdated: "",
          items: [
            {
              id: "fs-warn",
              name: "小伏笔",
              description: "",
              status: "planted",
              plantedChapter: 3,
              advancedChapters: [],
              relatedCharacters: [],
              relatedEvents: [],
              notes: "",
            },
          ],
        }),
        loadEmotionLedger: async () => ({
          lastUpdated: "",
          entries: [
            {
              characterName: "林晚",
              netValue: -1.5,
              valence: -0.3,
              arousal: 0.3,
              dominance: -0.1,
              lastUpdatedChapter: 6,
              history: [],
            },
          ],
        }),
        loadSubplotBoard: async () => {
          throw new Error("subplot err")
        },
        loadEmotionalArcs: async () => {
          throw new Error("arcs err")
        },
        listDrafts: async () => {
          throw new Error("drafts err")
        },
        runContinuityPreflight: vi.fn(async () => [
          {
            severity: "warning" as const,
            type: "canon_warn",
            message: "第9章超窗告警",
            evidence: "e1",
            relatedMemory: "m1",
            suggestion: "s1",
            continuityMeta: { subtype: "canon_warn", ref: "w9", chapter: 9 },
          },
          {
            severity: "warning" as const,
            type: "canon_warn",
            message: "第6章窗内告警",
            evidence: "e2",
            relatedMemory: "m2",
            suggestion: "s2",
            continuityMeta: { subtype: "canon_warn", ref: "w6", chapter: 6 },
          },
        ]),
      }),
    )
    expect(watchWindowRes.overallStatus).toBe("watch")
    expect(watchWindowRes.sections.emotion?.breakerTripped).toBe(false)
    expect(watchWindowRes.sections.canonRisk?.checkedChapter).toBe(6)
    expect(watchWindowRes.sections.canonRisk?.warningCount).toBe(1)
    expect(watchWindowRes.sections.canonRisk?.topFindings.map((f) => f.message)).toEqual([
      "第6章窗内告警",
    ])
    expect(watchWindowRes.riskTriggers).toContain("P1:canon_risk_warnings(1)")
    expect(watchWindowRes.degradedSignals.length).toBeGreaterThanOrEqual(3)

    const emotionBreakerAtRiskRes = await runAuditLongformHealth(
      "/proj",
      { currentChapter: 6, emotionBreakerThreshold: -2.0 },
      emptyDeps({
        loadEmotionLedger: async () => ({
          lastUpdated: "",
          entries: [
            {
              characterName: "林晚",
              netValue: -2.2,
              valence: -0.4,
              arousal: 0.4,
              dominance: -0.2,
              lastUpdatedChapter: 6,
              history: [],
            },
          ],
        }),
        runContinuityPreflight: vi.fn(async () => [
          {
            severity: "warning" as const,
            type: "canon_warn",
            message: "第6章窗内告警",
            evidence: "e2",
            relatedMemory: "m2",
            suggestion: "s2",
            continuityMeta: { subtype: "canon_warn", ref: "w6", chapter: 6 },
          },
        ]),
      }),
    )
    expect(emotionBreakerAtRiskRes.overallStatus).toBe("at_risk")
    expect(emotionBreakerAtRiskRes.sections.emotion?.breakerTripped).toBe(true)
    expect(emotionBreakerAtRiskRes.riskTriggers[0]).toBe(
      "P0:emotion_circuit_breaker_tripped(threshold=-2)",
    )
    expect(emotionBreakerAtRiskRes.riskTriggers).toContain("P1:canon_risk_warnings(1)")

    const windowRangeRes = await runAuditLongformHealth(
      "/proj",
      { chapterStart: 2, chapterEnd: 5 },
      emptyDeps(),
    )
    expect(windowRangeRes.currentChapter).toBe(5)

    const emptyCurrentDefault = await runAuditLongformHealth(
      "/proj",
      {},
      emptyDeps(),
    )
    expect(emptyCurrentDefault.currentChapter).toBe(1)
    expect(emptyCurrentDefault.sections.canonRisk?.checkedChapter).toBe(1)

    // Wave D: finalChapterCount=0 && readyDraftCount>=2 触发 high memoryGapWarning 与 P1:formal_memory_gap
    const gapRes = await runAuditLongformHealth(
      "/proj",
      {},
      emptyDeps({
        listChapters: async () => [],
        listSnapshots: async () => [],
        listDrafts: async () => [
          { id: "r1", chapterName: "第01章", content: "正文1", createdAt: 1, status: "draft", adoptionGate: { status: "passed" } },
          { id: "r2", chapterName: "第02章", content: "正文2", createdAt: 2, status: "draft", adoptionGate: { status: "passed" } },
        ],
      }),
    )
    expect(gapRes.memoryGapWarning?.code).toBe("FORMAL_MEMORY_GAP")
    expect(gapRes.overallStatus).toBe("watch")
    expect(gapRes.riskTriggers.some((t) => t.startsWith("P1:formal_memory_gap"))).toBe(true)
  })

  it("Wave D: audit.longform_health covers explicitCurrentChapter memory gap paths and snapshot fallback", async () => {
    const readyDrafts: ChapterDraft[] = [
      { id: "rd1", chapterName: "第1章", content: "正文1", createdAt: 1, status: "draft", adoptionGate: { status: "passed" } },
      { id: "rd2", chapterName: "第2章", content: "正文2", createdAt: 2, status: "draft", adoptionGate: { status: "passed" } },
    ]

    const skippedSection = await runAuditLongformHealth(
      "/proj",
      { currentChapter: 2, sections: ["emotion"] },
      emptyDeps({ listDrafts: async () => readyDrafts }),
    )
    expect(skippedSection.memoryGapWarning).toBeNull()

    const noListChaptersOverride = await runAuditLongformHealth(
      "/proj",
      { currentChapter: 2, sections: ["drafts"] },
      {
        loadForeshadowing: async () => ({ items: [], lastUpdated: "" }),
        loadStatus: async () => null,
        loadSubplotBoard: async () => ({ items: [], lastUpdated: "" }),
        loadEmotionLedger: async () => ({ entries: [], lastUpdated: "" }),
        loadEmotionalArcs: async () => ({ beats: [], lastUpdated: "" }),
        listDrafts: async () => readyDrafts,
        loadOutlineModel: async () => ({ model: null }),
        runContinuityPreflight: vi.fn(async () => []),
      },
    )
    expect(noListChaptersOverride.memoryGapWarning).toBeNull()

    const withOverrides = await runAuditLongformHealth(
      "/proj",
      { currentChapter: 2, sections: ["drafts"] },
      emptyDeps({
        listDrafts: async () => readyDrafts,
        listChapters: async () => {
          throw new Error("listChapters failed")
        },
        listSnapshots: async () => {
          throw new Error("listSnapshots failed")
        },
      }),
    )
    expect(withOverrides.memoryGapWarning?.code).toBe("FORMAL_MEMORY_GAP")
    expect(withOverrides.memoryGapWarning?.snapshotCount).toBeNull()

    const withEmotionAndSnap = await runAuditLongformHealth(
      "/proj",
      { currentChapter: 2, sections: ["drafts", "emotion"] },
      emptyDeps({
        listDrafts: async () => readyDrafts,
        listChapters: async () => [{ name: "001.md", path: "/p/001.md" }],
        listSnapshots: async () => [{ chapterNumber: 1 } as never],
      }),
    )
    expect(withEmotionAndSnap.memoryGapWarning?.code).toBe("FORMAL_MEMORY_GAP")
    expect(withEmotionAndSnap.memoryGapWarning?.arcBeatCount).toBe(0)

    const defaultSnapRes = await runAuditLongformHealth(
      "/proj",
      { sections: ["drafts"] },
      emptyDeps({
        listDrafts: async () => readyDrafts,
        listChapters: async () => [],
      }),
    )
    expect(defaultSnapRes.memoryGapWarning?.code).toBe("FORMAL_MEMORY_GAP")
  })
})

describe("draft.diff 边界与空行 Myers 补充", () => {
  it("draft.diff 覆盖空行中段、纯删除、数字文件名回退及 maxChars 截断", async () => {
    const emptyDraftDeps: Partial<DraftDiffDeps> = {
      listDrafts: async () => [],
      listChapters: async () => [],
      readFileText: async () => "",
    }
    await expect(runDraftDiff("/proj", { baseDraftId: "missing", targetDraftId: "d2" }, emptyDraftDeps)).rejects.toThrow()
    await expect(runDraftDiff("/proj", { baseDraftId: "d1", targetDraftId: "missing" }, emptyDraftDeps)).rejects.toThrow()
    await expect(runDraftDiff("/proj", {}, emptyDraftDeps)).rejects.toThrow()
    await expect(
      runDraftDiff(
        "/proj",
        { draftId: "d1", compareToFormal: true },
        {
          listDrafts: async () => [
            { id: "d1", chapterName: "番外：雨夜", content: "草稿", createdAt: 100, status: "draft" },
          ],
          listChapters: async () => [],
          readFileText: async () => "",
        },
      ),
    ).rejects.toThrow()

    const diffCases: Array<{
      baseText: string
      targetText: string
      identical: boolean
      added: number
      removed: number
      tokens: string[]
    }> = [
      {
        baseText: "head\n\ntail",
        targetText: "head\nA\n\nB\ntail",
        identical: false,
        added: 2,
        removed: 0,
        tokens: ["+A", "+B"],
      },
      {
        baseText: "head\n\ntail",
        targetText: "head\nX\nY\ntail",
        identical: false,
        added: 2,
        removed: 1,
        tokens: ["+X", "+Y"],
      },
      {
        baseText: "head\nA\n\nB\ntail",
        targetText: "head\n\ntail",
        identical: false,
        added: 0,
        removed: 2,
        tokens: ["-A", "-B"],
      },
      {
        baseText: "head\nX\nY\ntail",
        targetText: "head\n\ntail",
        identical: false,
        added: 1,
        removed: 2,
        tokens: ["-X", "-Y"],
      },
      {
        baseText: "",
        targetText: "",
        identical: true,
        added: 0,
        removed: 0,
        tokens: [],
      },
    ]

    for (const item of diffCases) {
      const res = await runDraftDiff(
        "/proj",
        { baseDraftId: "d1", targetDraftId: "d2" },
        {
          listDrafts: async () => [
            { id: "d1", chapterName: "第1章", content: item.baseText, createdAt: 100, status: "draft" },
            { id: "d2", chapterName: "第1章", content: item.targetText, createdAt: 200, status: "draft" },
          ],
        },
      )
      expect(res.identical).toBe(item.identical)
      expect(res.stats.addedLines).toBe(item.added)
      expect(res.stats.removedLines).toBe(item.removed)
      if (item.identical) {
        expect(res.hunks).toEqual([])
        expect(res.unifiedDiff).toBe("")
      } else {
        for (const token of item.tokens) {
          expect(res.unifiedDiff).toContain(token)
        }
      }
    }

    const delRes = await runDraftDiff(
      "/proj",
      { baseDraftId: "d1", targetDraftId: "d2", contextLines: 0 },
      {
        listDrafts: async () => [
          { id: "d1", chapterName: "第1章", content: "line1\nline2", createdAt: 100, status: "draft" },
          { id: "d2", chapterName: "第1章", content: "line1", createdAt: 200, status: "draft" },
        ],
      },
    )
    expect(delRes.unifiedDiff).toContain("-line2")

    const padPayload = "细纲正文扩展".repeat(25)
    const longLinesBase = Array.from({ length: 30 }, (_, i) => `第${i}行原始${padPayload}`).join("\n")
    const longLinesTarget = Array.from({ length: 30 }, (_, i) =>
      i === 1 || i === 28 ? `第${i}行修改${padPayload}` : `第${i}行原始${padPayload}`,
    ).join("\n")
    const longDrafts: ChapterDraft[] = [
      { id: "d1", chapterName: "第1章", content: longLinesBase, createdAt: 100, status: "draft" },
      { id: "d2", chapterName: "第1章", content: longLinesTarget, createdAt: 200, status: "draft" },
    ]

    const maxCharRes = await runDraftDiff(
      "/proj",
      { baseDraftId: "d1", targetDraftId: "d2", contextLines: 0, maxChars: 500 },
      { listDrafts: async () => longDrafts },
    )
    expect(maxCharRes.truncated).toBe(true)
    expect(maxCharRes.truncatedReason).toBe("max_chars_exceeded")
    expect(maxCharRes.unifiedDiff.length).toBeLessThanOrEqual(500)
    expect(maxCharRes.hunks).toHaveLength(1)

    const maxHunkRes = await runDraftDiff(
      "/proj",
      { baseDraftId: "d1", targetDraftId: "d2", contextLines: 0, maxHunks: 1 },
      { listDrafts: async () => longDrafts },
    )
    expect(maxHunkRes.truncated).toBe(true)
    expect(maxHunkRes.truncatedReason).toBe("max_hunks_exceeded")
    expect(maxHunkRes.hunks).toHaveLength(1)

    const hugeFirstHunkDrafts: ChapterDraft[] = [
      { id: "d1", chapterName: "第1章", content: `${"原".repeat(400)}\n结尾`, createdAt: 100, status: "draft" },
      { id: "d2", chapterName: "第1章", content: `${"改".repeat(400)}\n结尾`, createdAt: 200, status: "draft" },
    ]
    const tinyMaxRes = await runDraftDiff(
      "/proj",
      { baseDraftId: "d1", targetDraftId: "d2", contextLines: 0, maxChars: 500 },
      { listDrafts: async () => hugeFirstHunkDrafts },
    )
    expect(tinyMaxRes.truncated).toBe(true)
    expect(tinyMaxRes.truncatedReason).toBe("max_chars_exceeded")
    expect(tinyMaxRes.unifiedDiff.length).toBeLessThanOrEqual(500)
    expect(tinyMaxRes.hunks).toHaveLength(1)
    expect(tinyMaxRes.hunks[0]?.lines).toHaveLength(1)

    const listFailRes = await runDraftDiff(
      "/proj",
      { draftId: "d7", chapterNumber: 7, compareToFormal: true },
      {
        listChapters: async () => {
          throw new Error("list failed")
        },
        listDrafts: async () => [
          { id: "d7", chapterName: "第7章", content: "草稿内容", createdAt: 100, status: "draft" },
        ],
      },
    )
    expect(listFailRes.unifiedDiff).toContain("+草稿内容")

    const numericChapterRes = await runDraftDiff(
      "/proj",
      { draftId: "d7", chapterNumber: 7, compareToFormal: true },
      {
        listChapters: async () => [{ name: "007.md", path: "/proj/chapters/007.md" }],
        readFileText: async () => "正文章节内容",
        listDrafts: async () => [
          { id: "d7", chapterName: "第7章", content: "草稿修改内容", createdAt: 100, status: "draft" },
        ],
      },
    )
    expect(numericChapterRes.unifiedDiff).toContain("-正文章节内容")
  })
})
