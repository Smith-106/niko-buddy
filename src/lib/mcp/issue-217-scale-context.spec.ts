// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import { listChapterDrafts, type DraftManagerDeps } from "@/lib/novel/chapter"
import { pruneContextPackByBudget, type ContextPack } from "@/lib/novel/context"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { NovelReviewResult } from "@/lib/novel/review"
import { DEFAULT_NOVEL_CONFIG, DEFAULT_RERANK_CONFIG } from "@/stores/wiki-store"
import { runWorkflowPrepareChapterBundle } from "./bundle-tools"
import {
  createPrepareWriteCache,
  runPrepareWriteContext,
  type PrepareWriteContextDeps,
} from "./context-inspection-prepare"
import type { ContextRuntimeConfig } from "./context-inspection-projection"
import {
  runMechanicalGateForMcp,
  type MechanicalGateCompactReport,
} from "./mechanical-gate"
import { dispatchStateRequest } from "./state-bridge-handlers"
import type { StateBridgeDeps, StateRequestPayload } from "./state-bridge-types"

function toBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function makeRuntimeConfig(): ContextRuntimeConfig {
  return {
    novelMode: true,
    novelConfig: {
      ...DEFAULT_NOVEL_CONFIG,
      contextTokenBudget: 16_000,
      hardInjectEnabled: true,
    },
    llmConfig: {
      provider: "openai",
      apiKey: "",
      model: "test",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 128_000,
      httpConnectTimeoutMs: 10_000,
    },
    embeddingConfig: { enabled: false, endpoint: "", apiKey: "", model: "" },
    rerankConfig: { ...DEFAULT_RERANK_CONFIG, enabled: false },
    revisionFeedbackWindowConfig: {
      currentChapterIncludeShouldImprove: true,
      previousChapterCarryEnabled: true,
      lookbackChapterCount: 3,
      lookbackIncludeMustFixOnly: true,
    },
  }
}

function makeCleanChapterProse(paragraphCount = 45): string {
  const parts: string[] = []
  for (let i = 1; i <= paragraphCount; i += 1) {
    parts.push(
      `第${i}段，林渊沿着寒潭青石缓步前行，袖口沾了霜雪，他伸手按住腰间剑柄，听着风声掠过枯枝，暗暗估算前方渡口守卫换班的时辰。`,
    )
  }
  return parts.join("\n\n")
}

function makeBlindReviewPack(overrides: Partial<ContextPack> = {}): ContextPack {
  return {
    task: "审读第155章草稿",
    chapterGoal: "林渊在北境寒潭正面击溃追兵。",
    outline: "SECRET_OUTLINE_SPOILER: 幕后真凶其实是三长老并在第160章反水。",
    recentSummaries: ["第154章摘要：林渊退入寒潭。"],
    previousChapterEnding: "冰面裂开，白玉律尺发出低鸣。",
    characterStates: "- 林渊：重伤未愈",
    soulDoc: "冷峻写实修仙基调。",
    characterAuras: "林渊：短句克制。",
    cognitionStates: "林渊尚不知守军动向。",
    foreshadowingStates: "SECRET_FORESHADOW_SPOILER: 青铜铃实为镇魂器，第180章引爆。",
    timeline: "深冬初雪第三夜。",
    relatedSettings: "北境寒潭地理志。",
    canonRules: "永久道行池不可逆扣。",
    writingStyle: "古典白话结合快节奏悬疑。",
    searchResults: "历史检索片段。",
    graphSearchResults: "图谱检索片段。",
    mustDo: "必须兑现律尺反噬。",
    mustAvoid: "禁止死人复生。",
    nextChapterAdvice: "SECRET_NEXT_ADVICE_SPOILER: 下章直接安排三长老截杀。",
    revisionDirectives: "SECRET_PREV_REVIEW_DIRECTIVE: 上轮审稿指出节奏拖沓需要大改第三段。",
    worldBlueprint: "九洲势力格局与灵脉骨架。",
    segmentSummaries: "第一卷至第五卷跨卷压缩摘要。",
    communitySummaries: "北境边军与玄霜阁社区宏观摘要。",
    styleExemplars: [
      {
        exemplarId: "ex-1",
        chapterId: "chapter-102",
        markType: "style",
        text: "霜风卷起半片残旗，铁甲碰撞声从雪幕后一寸寸逼近。",
        createdAt: "2026-10-01T00:00:00Z",
      },
    ],
    ...overrides,
  }
}

describe("Issue #217-1: gate.check(mechanical, compact) < 8KB at 155-chapter scale", () => {
  it("keeps compact payload strictly under 8 KB on a synthetic 155-chapter library with historical noise and honors maxIssues", async () => {
    const syntheticFindings: NovelReviewResult[] = []
    for (let ch = 1; ch <= 145; ch += 1) {
      syntheticFindings.push({
        severity: ch % 5 === 0 ? "warning" : "info",
        type: "consistency_mechanical",
        message: `龙套角色「边城商贩${ch}」已连续 ${155 - ch} 章未出场，请确认是否遗忘或退场`,
        evidence: `character:边城商贩${ch}, lastSeenChapter=${ch}, currentChapter=155`,
        relatedMemory: ".novel/character-states.json",
        suggestion: "补角色出场或显式标记离场",
        continuityMeta: { subtype: "absent_character", ref: `char_npc_${ch}`, chapter: ch },
      })
    }
    for (let t = 1; t <= 12; t += 1) {
      syntheticFindings.push({
        severity: "warning",
        type: "consistency_mechanical",
        message: `支线「旧案${t}」已休眠超过 20 章未推进`,
        evidence: `subplot:old_${t}, lastSeen=${t}`,
        relatedMemory: ".novel/subplot-board.json",
        suggestion: "适时回收或标记休眠",
        continuityMeta: { subtype: "dormant_thread", ref: `thread_${t}`, chapter: t },
      })
    }
    // 本章真实高危 error 与本章高危 warning 必须保留
    syntheticFindings.push(
      {
        severity: "error",
        type: "consistency_mechanical",
        message: "已故角色「顾寒」在第 155 章重新活跃",
        evidence: "character:顾寒, status=dead, currentChapter=155",
        relatedMemory: ".novel/character-states.json",
        suggestion: "删除已故角色在场动作或改为回忆叙述",
        continuityMeta: { subtype: "dead_character_state", ref: "char_guhan", chapter: 155 },
      },
      {
        severity: "warning",
        type: "consistency_mechanical",
        message: "第 155 章物品「白玉律尺」归属冲突",
        evidence: "item:白玉律尺",
        relatedMemory: ".novel/snapshots/154.snapshot.json",
        suggestion: "核对物品交接链",
        continuityMeta: { subtype: "lost_item", ref: "item_ruler", chapter: 155 },
      },
    )

    const preflightSpy = vi.fn(async () => syntheticFindings)
    const missingFile = async () => {
      const err = new Error("ENOENT") as NodeJS.ErrnoException
      err.code = "ENOENT"
      throw err
    }

    const compactReport: MechanicalGateCompactReport = await runMechanicalGateForMcp(
      {
        projectPath: "/book-155",
        text: makeCleanChapterProse(45),
        chapterNumber: 155,
        detailLevel: "compact",
      },
      {
        readFileText: missingFile,
        listChapters: async () =>
          Array.from({ length: 155 }, (_, i) => ({
            name: `chapter-${String(i + 1).padStart(3, "0")}.md`,
            path: `/book-155/wiki/chapters/chapter-${String(i + 1).padStart(3, "0")}.md`,
          })),
        runContinuityPreflight: preflightSpy,
        loadCharacterNames: async () => ["林渊", "顾寒"],
        analyzeStatisticalFactors: async () => null,
      },
    )

    // 1) compact 模式透传 includeNonBlockingAudit: false
    expect(preflightSpy).toHaveBeenCalledWith(
      "/book-155",
      155,
      expect.objectContaining({ readOnly: true, includeNonBlockingAudit: false }),
    )
    // 2) 155 章合成书库响应序列化体严格 < 8 KB (8192 bytes)
    const serializedBytes = Buffer.byteLength(JSON.stringify(compactReport), "utf8")
    expect(serializedBytes).toBeLessThan(8192)
    // 3) 仅保留 error 与本章高危 warning，剔除 145 条 absent_character 与 12 条 dormant_thread
    expect(compactReport.issues.some((i) => i.continuityMeta?.subtype === "dead_character_state")).toBe(true)
    expect(compactReport.issues.some((i) => i.continuityMeta?.subtype === "lost_item")).toBe(true)
    expect(compactReport.issues.some((i) => i.continuityMeta?.subtype === "absent_character")).toBe(false)
    expect(compactReport.issues.some((i) => i.continuityMeta?.subtype === "dormant_thread")).toBe(false)
    expect(compactReport.issues.every((i) => i.severity !== "info")).toBe(true)
    // 4) 分类计数摘要完整保留全书历史计数
    expect(compactReport.issueCategorySummary.absent_character).toEqual({
      error: 0,
      warning: 29,
      info: 116,
    })
    expect(compactReport.issueCategorySummary.dormant_thread).toEqual({
      error: 0,
      warning: 12,
      info: 0,
    })
    expect(compactReport.issuesFilteredCount).toBeGreaterThanOrEqual(157)
    expect(compactReport.issuesTruncated).toBe(true)

    // 5) 支持 maxIssues 显式封顶
    const cappedReport = await runMechanicalGateForMcp(
      {
        projectPath: "/book-155",
        text: makeCleanChapterProse(45),
        chapterNumber: 155,
        detailLevel: "compact",
        maxIssues: 1,
      },
      {
        readFileText: missingFile,
        listChapters: async () => [],
        runContinuityPreflight: preflightSpy,
        loadCharacterNames: async () => ["林渊", "顾寒"],
        analyzeStatisticalFactors: async () => null,
      },
    )
    expect(cappedReport.issues).toHaveLength(1)
    expect(cappedReport.issues[0]?.severity).toBe("error")
    expect(cappedReport.issuesTruncated).toBe(true)
  })
})

describe("Issue #217-2: draft.read(list) pagination/filtering + default includeBody=false", () => {
  it("filters by status/chapterNumber, paginates with limit/offset, and omits body reads by default", async () => {
    const bodyText = "这是长达两万字的正文内容。".repeat(400)
    const files = new Map<string, string>()
    const records = [
      { id: "d_ch10_a", chapter: "第10章 寒潭", status: "draft", createdAt: 1000 },
      { id: "d_ch10_b", chapter: "第10章 寒潭续", status: "saved", createdAt: 2000 },
      { id: "d_ch11_a", chapter: "第11章 破阵", status: "draft", createdAt: 3000 },
      { id: "d_ch11_b", chapter: "第11章 破阵二稿", status: "draft", createdAt: 4000 },
      { id: "d_ch11_c", chapter: "第11章 破阵三稿", status: "draft", createdAt: 5000 },
    ]
    for (const r of records) {
      files.set(
        `/book/.qm-drafts/${r.id}.md`,
        `---\ndraft_id: ${r.id}\nchapter_name: ${JSON.stringify(r.chapter)}\nstatus: ${r.status}\ncreated_at: ${r.createdAt}\n---\n\n${bodyText}`,
      )
    }

    const readBase64Spy = vi.fn(async (path: string) => ({
      base64: toBase64Utf8(files.get(path) ?? ""),
      mimeType: "text/markdown",
    }))
    const deps: DraftManagerDeps = {
      fileExists: async (p) => p === "/book/.qm-drafts" || files.has(p),
      createDirectory: async () => undefined,
      writeFile: async () => undefined,
      writeFileAtomic: async () => undefined,
      readFile: async (p) => files.get(p) ?? "",
      listDirectory: async () =>
        records.map((r) => ({
          name: `${r.id}.md`,
          path: `/book/.qm-drafts/${r.id}.md`,
          is_dir: false,
        })),
      readFileAsBase64: readBase64Spy,
    }

    let meta: { total: number; hasMore: boolean } | undefined
    const page1 = await listChapterDrafts("/book", deps, {
      status: "draft",
      chapterNumber: 11,
      limit: 2,
      offset: 0,
      onMeta: (m) => {
        meta = m
      },
    })
    expect(meta).toEqual({ total: 3, hasMore: true })
    expect(page1.map((d) => d.id)).toEqual(["d_ch11_c", "d_ch11_b"])
    // 默认 includeBody: false，不把正文驻留内存，也不触发 readFileAsBase64 整文校验
    expect(page1.every((d) => d.content === "")).toBe(true)
    expect(readBase64Spy).not.toHaveBeenCalled()

    // 显式 includeBody: true 时，仅对分页后的 1 条读取完整正文
    const page2WithBody = await listChapterDrafts("/book", deps, {
      status: "draft",
      chapterNumber: 11,
      limit: 1,
      offset: 2,
      includeBody: true,
    })
    expect(page2WithBody.map((d) => d.id)).toEqual(["d_ch11_a"])
    expect(page2WithBody[0]?.content).toBe(bodyText)
    expect(readBase64Spy).toHaveBeenCalledTimes(1)
  })

  it("handles draft-list filter/pagination/includeBody in state-bridge-handlers", async () => {
    const mockDrafts: ChapterDraft[] = [
      { id: "d1", chapterName: "第5章 试探", content: "BODY_1", createdAt: 100, status: "saved" },
      { id: "d2", chapterName: "第6章 对峙", content: "BODY_2", createdAt: 200, status: "draft" },
      { id: "d3", chapterName: "第6章 对峙二稿", content: "BODY_3", createdAt: 300, status: "draft" },
    ]
    const deps = {
      readProjectPath: () => "/book",
      listDrafts: vi.fn(async () => mockDrafts),
    } as unknown as StateBridgeDeps

    const resDefault = await dispatchStateRequest(
      { id: "req-1", op: "draft-list", params: { status: "draft", chapterNumber: 6, limit: 1, offset: 0 } } as StateRequestPayload,
      deps,
      async () => [],
    )
    expect(resDefault.ok).toBe(true)
    const val1 = resDefault.value as {
      total: number
      hasMore: boolean
      includeBody: boolean
      drafts: Array<{ draftId: string; content?: string }>
    }
    expect(val1.total).toBe(2)
    expect(val1.hasMore).toBe(true)
    expect(val1.includeBody).toBe(false)
    expect(val1.drafts.map((d) => d.draftId)).toEqual(["d3"])
    expect(val1.drafts[0]).not.toHaveProperty("content")

    const resWithBody = await dispatchStateRequest(
      { id: "req-2", op: "draft-list", params: { status: "draft", chapterNumber: 6, limit: 1, offset: 1, includeBody: true } } as StateRequestPayload,
      deps,
      async () => [],
    )
    expect(resWithBody.ok).toBe(true)
    const val2 = resWithBody.value as {
      total: number
      hasMore: boolean
      includeBody: boolean
      drafts: Array<{ draftId: string; content?: string }>
    }
    expect(val2.total).toBe(2)
    expect(val2.hasMore).toBe(false)
    expect(val2.includeBody).toBe(true)
    expect(val2.drafts[0]?.draftId).toBe("d2")
    expect(val2.drafts[0]?.content).toBe("BODY_2")
  })
})

describe("Issue #217-3: context engine, blind review anti-spoiler, bundle paging, and full-file fingerprint", () => {
  it("ignores unrendered recentChapterContents in pruneContextPackByBudget under layeredRecall='default' so rendered L2 sections are not evicted", () => {
    const hugeRawChapters = ["第154章整章原文。".repeat(2500), "第153章整章原文。".repeat(2500)]
    const pack = makeBlindReviewPack({ recentChapterContents: hugeRawChapters })

    const defaultPruned = pruneContextPackByBudget(pack, {
      budgetTokens: 4000,
      layeredRecall: "default",
    })
    expect(defaultPruned.report.includedSlices.some((s) => s.key === "recentChapterContents")).toBe(false)
    expect(defaultPruned.report.excludedSlices.some((s) => s.key === "recentChapterContents")).toBe(false)
    for (const key of [
      "writingStyle",
      "styleExemplars",
      "worldBlueprint",
      "segmentSummaries",
      "communitySummaries",
    ]) {
      expect(
        defaultPruned.report.includedSlices.some((s) => s.key === key),
        `${key} should stay included under default layeredRecall`,
      ).toBe(true)
    }

    // 当显式 layeredRecall="full" 时，recentChapterContents 会被实际渲染，因此必须纳入预算计算
    const fullPruned = pruneContextPackByBudget(pack, {
      budgetTokens: 4000,
      layeredRecall: "full",
    })
    const accounted =
      fullPruned.report.includedSlices.some((s) => s.key === "recentChapterContents")
      || fullPruned.report.excludedSlices.some((s) => s.key === "recentChapterContents")
    expect(accounted).toBe(true)
  })

  it("strips revisionDirectives, outline, nextChapterAdvice, and foreshadowingStates in blind review mode (draftId + dimension)", async () => {
    const draft: ChapterDraft = {
      id: "draft_ch155",
      chapterName: "第155章 寒潭决战",
      content: "林渊挥剑斩断冰柱，雪屑飞溅。",
      createdAt: 1_700_000_000_000,
      status: "draft",
    }
    const deps: PrepareWriteContextDeps = {
      readProjectPath: () => "/book",
      readRuntimeConfig: () => makeRuntimeConfig(),
      listChapters: async () => [{ name: "第154章.md", path: "/book/wiki/chapters/第154章.md" }],
      listDrafts: async () => [draft],
      readDraft: async () => draft,
      buildContextPack: async () => makeBlindReviewPack(),
      buildChapterPlan: async () => null as never,
      loadGoldMaterials: async () => ({ anchors: [], exemplars: [], merged: [] }),
      prepareCache: createPrepareWriteCache(),
    }

    const blindRes = await runPrepareWriteContext(
      "/book",
      {
        draftId: "draft_ch155",
        dimension: "thrill",
        includePack: true,
        includePlanningView: false,
      },
      deps,
    )
    const spoilers = [
      "SECRET_OUTLINE_SPOILER",
      "SECRET_FORESHADOW_SPOILER",
      "SECRET_NEXT_ADVICE_SPOILER",
      "SECRET_PREV_REVIEW_DIRECTIVE",
    ]
    for (const token of spoilers) {
      expect(blindRes.dimension?.prompt).not.toContain(token)
      expect(blindRes.prompt.text).not.toContain(token)
    }
    expect(blindRes.contextPack?.outline).toBe("")
    expect(blindRes.contextPack?.revisionDirectives).toBe("")
    expect(blindRes.contextPack?.nextChapterAdvice).toBe("")
    expect(blindRes.contextPack?.foreshadowingStates).toBe("")
  })

  it("uses compact:true in workflow.prepare_chapter_bundle and forwards prepareId/page/offset without double injection", async () => {
    const readRulesSnapshot = vi.fn(async () => ({ compact: true }))
    const prepareWriteContext = vi.fn(async (_pp: string, p: Record<string, unknown>) => ({
      prepareId: p.prepareId ?? "prep_page_1",
      targetChapter: 155,
      prompt: { text: "PAGE_2", offset: 16000, limit: 16000, hasMore: false },
    }))

    const res = await runWorkflowPrepareChapterBundle(
      "/book",
      { prepareId: "prep_page_1", page: 2, limit: 16000 },
      {
        readProjectPath: () => "/book",
        loadStatus: async () => null,
        listChapters: async () => [],
        readFileText: async () => "",
        workflowNext: async () => ({ recommendedAction: "draft" }),
        prepareWriteContext,
        readRulesSnapshot,
      } as unknown as StateBridgeDeps,
      async () => [],
    )

    expect(readRulesSnapshot).toHaveBeenCalledWith(
      "/book",
      ["bookRules", "writingStyle", "antiAi"],
      { compact: true },
    )
    expect(prepareWriteContext).toHaveBeenCalledWith(
      "/book",
      expect.objectContaining({
        prepareId: "prep_page_1",
        page: 2,
        limit: 16000,
      }),
    )
    // 传 prepareId 且未显式指定 targetChapter 时，不塞入回退 targetChapter: 1 避免触发缓存漂移拒绝
    const passedParams = prepareWriteContext.mock.calls[0]?.[1] as Record<string, unknown>
    expect(passedParams.targetChapter).toBeUndefined()
    expect(res.targetChapter).toBe(155)
    expect(res.chapterNumberFallback).toBeUndefined()
  })

  it("detects mid-file edits in book-rules.md and edits in all 5 extra store files via full-file disk fingerprint", async () => {
    const head = "A".repeat(80)
    const tail = "Z".repeat(80)
    const disk = new Map<string, string>([
      ["/book/.novel/book-rules.md", `${head}MIDDLE_V1${tail}`],
      ["/book/.novel/secrecy-locks.json", '{"locks":[]}'],
      ["/book/.novel/characters-store.json", '{"characters":[]}'],
      ["/book/.novel/plot-store.json", '{"arcs":[]}'],
      ["/book/.novel/outline-model.json", '{"chapters":[]}'],
      ["/book/.novel/writing-style.md", "冷峻克制"],
    ])
    const cache = createPrepareWriteCache()
    const deps: PrepareWriteContextDeps = {
      readProjectPath: () => "/book",
      readRuntimeConfig: () => makeRuntimeConfig(),
      listChapters: async () => [{ name: "第10章.md", path: "/book/wiki/chapters/第10章.md" }],
      listDrafts: async () => [],
      readFileText: async (path) => {
        const hit = disk.get(path)
        if (hit === undefined) throw new Error(`ENOENT: ${path}`)
        return hit
      },
      buildContextPack: async () => makeBlindReviewPack(),
      buildChapterPlan: async () => null as never,
      loadGoldMaterials: async () => ({ anchors: [], exemplars: [], merged: [] }),
      prepareCache: cache,
    }

    const mutations: Array<[string, string]> = [
      ["/book/.novel/book-rules.md", `${head}MIDDLE_V2${tail}`],
      ["/book/.novel/secrecy-locks.json", '{"locks":[{"id":"l1"}]}'],
      ["/book/.novel/characters-store.json", '{"characters":[{"name":"林渊"}]}'],
      ["/book/.novel/plot-store.json", '{"arcs":[{"id":"a1"}]}'],
      ["/book/.novel/outline-model.json", '{"chapters":[{"n":11}]}'],
      ["/book/.novel/writing-style.md", "凌厉短句"],
    ]

    for (const [filePath, nextContent] of mutations) {
      const first = await runPrepareWriteContext("/book", { includePlanningView: false }, deps)
      // 未改动前应命中缓存
      const second = await runPrepareWriteContext(
        "/book",
        { prepareId: first.prepareId, includePlanningView: false },
        deps,
      )
      expect(second.prepareCache.hit).toBe(true)

      // 改动磁盘文件后，prepareId 复用必须立即感知并拒绝
      disk.set(filePath, nextContent)
      await expect(
        runPrepareWriteContext(
          "/book",
          { prepareId: first.prepareId, includePlanningView: false },
          deps,
        ),
      ).rejects.toThrow(/磁盘/)
    }
  })
})
