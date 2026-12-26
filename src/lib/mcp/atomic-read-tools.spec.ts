// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { StyleExemplar } from "@/lib/novel/de-ai"
import type { OutlineModel } from "@/lib/novel/director"
import type { ForeshadowingStore } from "@/lib/novel/memory"
import {
  runChapterSearch,
  runCharacterRead,
  runForeshadowingList,
  runOutlineRead,
  runStyleExemplars,
} from "./atomic-read-tools"

describe("atomic-read-tools: foreshadowing.list", () => {
  const sampleStore: ForeshadowingStore = {
    lastUpdated: "2026-11-26T00:00:00Z",
    items: [
      {
        id: "fs-normal",
        name: "铜钥匙",
        description: "门房留下的铜钥匙",
        status: "planted",
        plantedChapter: 10,
        advancedChapters: [],
        relatedCharacters: ["林雾"],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "fs-critical",
        name: "旧怀表",
        description: "陈砚父亲失踪前留下的坏怀表",
        status: "planted",
        plantedChapter: 1,
        advancedChapters: [],
        relatedCharacters: ["陈砚"],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "fs-warning",
        name: "黑衣船夫",
        description: "反复出现在雾港码头的船夫",
        status: "advanced",
        plantedChapter: 2,
        advancedChapters: [3],
        relatedCharacters: ["陈砚", "苏九"],
        relatedEvents: [],
        notes: "",
      },
      {
        id: "fs-resolved",
        name: "旧密信",
        description: "已揭晓真伪的密信",
        status: "resolved",
        plantedChapter: 1,
        advancedChapters: [2],
        resolvedChapter: 4,
        relatedCharacters: ["陈砚"],
        relatedEvents: [],
        notes: "",
      },
    ],
  }

  it("按 critical > warning > normal 排序，支持 overdue、character 过滤、debt 附带与分页", async () => {
    const allRes = await runForeshadowingList(
      "/proj",
      { currentChapter: 14, includeDebt: true },
      { loadTracker: async () => sampleStore },
    )
    expect(allRes.currentChapter).toBe(14)
    expect(allRes.watermarkChapter).toBe(10)
    expect(allRes.total).toBe(4)
    expect(allRes.countsByStatus).toEqual({
      planted: 2,
      advanced: 1,
      resolved: 1,
      abandoned: 0,
    })
    expect(allRes.items.map((i) => i.id)).toEqual([
      "fs-critical",
      "fs-warning",
      "fs-normal",
      "fs-resolved",
    ])
    expect(allRes.debt?.criticalCount).toBe(1)
    expect(allRes.debt?.warningCount).toBe(1)
    expect(allRes.meta).toEqual({ readOnly: true, llmCalls: 0, diskWrites: 0 })

    const overdueRes = await runForeshadowingList(
      "/proj",
      { status: "overdue", currentChapter: 14, character: "陈砚" },
      { loadTracker: async () => sampleStore },
    )
    expect(overdueRes.items.map((i) => i.id)).toEqual(["fs-critical", "fs-warning"])
    expect(overdueRes.debt).toBeDefined()

    const paged = await runForeshadowingList(
      "/proj",
      { currentChapter: 14, offset: 1, limit: 2 },
      { loadTracker: async () => sampleStore },
    )
    expect(paged.items.map((i) => i.id)).toEqual(["fs-warning", "fs-normal"])
    expect(paged.hasMore).toBe(true)
  })

  it("拒绝非法 status / debtLevel / 未知参数", async () => {
    await expect(runForeshadowingList("/proj", { status: "bad" })).rejects.toThrow(/status/)
    await expect(runForeshadowingList("/proj", { debtLevel: "high" })).rejects.toThrow(/debtLevel/)
    await expect(runForeshadowingList("/proj", { extra: 1 })).rejects.toThrow(/未知/)
  })
})

describe("atomic-read-tools: character.read", () => {
  it("聚合角色状态/灵魂/实体页，支持 name 精确查询、aliveOnly、includeAura 默认策略与损坏 JSON 降级警告", async () => {
    const baseDeps = {
      loadCharacterStates: async () => ({
        lastUpdated: "2026-11-26T00:00:00Z",
        characters: [
          {
            characterName: "陈砚",
            currentLocation: "雾港码头",
            status: "轻伤",
            equipment: ["铜钥匙"],
            abilities: ["推理"],
            relationships: { 苏九: "合作" } as Record<string, string>,
            lastUpdatedChapter: 5,
            lastUpdatedAt: "2026-11-26",
            isAlive: true,
          },
          {
            characterName: "老周",
            currentLocation: "旧仓库",
            status: "已故",
            equipment: [] as string[],
            abilities: [] as string[],
            relationships: {} as Record<string, string>,
            lastUpdatedChapter: 3,
            lastUpdatedAt: "2026-11-25",
            isAlive: false,
            deathChapter: 3,
          },
        ],
      }),
      listBindableNovelCharacters: async () => ["陈砚", "苏九"],
      getCharacterAuraBindings: async () => [
        { characterName: "陈砚", auraId: "builtin-lu-xun", aliases: ["阿砚"] },
      ],
      listCharacterAuras: async () => [
        {
          id: "builtin-lu-xun",
          builtIn: true,
          name: "鲁迅",
          category: "文学思想",
          sourceNote: "内置",
          corpus: "冷峻",
          styleDescription: "解剖刀般冷峻",
          behaviorRules: "直面骨头",
          boundaries: "不冒充真人",
          notes: "",
        },
      ],
      listEntityFiles: async () => [
        { name: "陈砚", path: "/proj/wiki/entities/characters/陈砚.md" },
      ],
      readFileText: async (path: string) => `# 实体页\n${path}`,
    }

    // 单角色查询：默认 includeAura=true 并附带 entityMarkdown
    const single = await runCharacterRead("/proj", { name: "阿砚" }, baseDeps)
    expect(single.filteredTotal).toBe(1)
    expect(single.characters[0]?.name).toBe("陈砚")
    expect(single.characters[0]?.aura?.aura?.name).toBe("鲁迅")
    expect(single.characters[0]?.entityMarkdown).toContain("# 实体页")
    expect(single.meta).toEqual({ readOnly: true, llmCalls: 0, diskWrites: 0 })

    // 列表查询：默认 includeAura=false，aliveOnly 排除已死角色，includeRelationships=false 隐藏关系
    const list = await runCharacterRead(
      "/proj",
      { aliveOnly: true, includeRelationships: false },
      baseDeps,
    )
    expect(list.characters.map((c) => c.name)).not.toContain("老周")
    expect(list.characters.map((c) => c.name)).toContain("陈砚")
    expect(list.characters[0]?.aura).toBeUndefined()
    expect(list.characters[0]?.relationships).toBeUndefined()
    expect(list.characters[0]?.state?.relationships).toBeUndefined()

    // 损坏 character-states.json 优雅降级为脱敏 warnings
    const corrupt = await runCharacterRead("/proj", {}, {
      ...baseDeps,
      loadCharacterStates: async () => {
        throw new Error("SyntaxError: secret raw JSON {bad}")
      },
    })
    expect(corrupt.warnings).toHaveLength(1)
    expect(corrupt.warnings[0]).not.toContain("secret raw JSON")
    expect(corrupt.characters.map((c) => c.name)).toContain("苏九")
  })

  it("严格拒绝 name 路径遍历字符", async () => {
    for (const badName of ["../evil", "a/b", "a\\b", "bad\0name"]) {
      await expect(runCharacterRead("/proj", { name: badName })).rejects.toThrow(/name 非法/)
    }
  })
})

describe("atomic-read-tools: outline.read (零 searchWiki / 零网络)", () => {
  const sampleModel: OutlineModel = {
    schemaVersion: 2,
    updatedAt: "2026-11-26T00:00:00Z",
    volumes: [
      {
        number: 1,
        title: "第一卷 雾港",
        arc: "调查失踪案",
        chapters: [1, 2, 3, 4, 5].map((n) => ({
          id: `v01c00${n}`,
          volume: 1,
          chapter: n,
          title: `第${n}章`,
          pov: "陈砚",
          arc: "开篇弧",
          entities: ["陈砚"],
          foreshadow: { plant: n === 1 ? ["fs1"] : [], payoff: [] },
          constraints: ["不揭晓幕后真凶"],
          prose: { goal: `第${n}章目标`, scenes: [`场景${n}`], emotion: "悬疑" },
          updatedAt: "2026-11-26",
        })),
      },
    ],
  }

  it("支持 chapterNumber+window 窗口读取 + directMarkdown，且 includeSummaryOnly=true 跳过全文", async () => {
    const readDirect = vi.fn(async () => "# 第3章本地细纲")
    const winRes = await runOutlineRead(
      "/proj",
      { chapterNumber: 3, window: 1 },
      {
        loadOutlineModel: async () => ({ model: sampleModel, migratedFrom: null }),
        readChapterOutlineDirect: readDirect,
        listDirectory: async () => [
          { name: "story-outline.md", path: "/proj/wiki/outlines/story-outline.md", is_dir: false },
        ],
        readFileText: async () => "# 总纲",
      },
    )
    expect(winRes.mode).toBe("chapter_window")
    expect(winRes.range).toEqual({ start: 2, end: 4 })
    expect(winRes.chapters?.map((c) => c.chapter)).toEqual([2, 3, 4])
    expect(winRes.directMarkdown).toBe("# 第3章本地细纲")
    expect(readDirect).toHaveBeenCalledTimes(1)

    readDirect.mockClear()
    const summaryOnly = await runOutlineRead(
      "/proj",
      { chapterNumber: 3, window: 1, includeSummaryOnly: true },
      {
        loadOutlineModel: async () => ({ model: sampleModel, migratedFrom: null }),
        readChapterOutlineDirect: readDirect,
        listDirectory: async () => [],
        readFileText: async () => "",
      },
    )
    expect(summaryOnly.directMarkdown).toBeNull()
    expect(readDirect).not.toHaveBeenCalled()
    expect((summaryOnly.chapters?.[0] as { goal?: string }).goal).toBe("第2章目标")
  })

  it("filename 与 chapterNumber/volume 互斥，且严格校验单段安全 .md 文件名", async () => {
    await expect(
      runOutlineRead("/proj", { filename: "story-outline.md", chapterNumber: 1 }),
    ).rejects.toThrow(/参数冲突/)
    await expect(
      runOutlineRead("/proj", { filename: "../escape.md" }),
    ).rejects.toThrow(/filename 非法/)
    await expect(
      runOutlineRead("/proj", { filename: "CON.md" }),
    ).rejects.toThrow(/保留/)

    const fileRes = await runOutlineRead(
      "/proj",
      { filename: "story-outline.md", offset: 0, limit: 10 },
      {
        loadOutlineModel: async () => ({ model: null, migratedFrom: null }),
        readChapterOutlineDirect: async () => "",
        listDirectory: async () => [],
        readFileText: async () => "0123456789ABCDEF",
      },
    )
    expect(fileRes.mode).toBe("file")
    expect(fileRes.content).toBe("0123456789")
    expect(fileRes.hasMore).toBe(true)
  })
})

describe("atomic-read-tools: style.exemplars", () => {
  const exemplars: StyleExemplar[] = [
    {
      exemplarId: "ex-1",
      chapterId: "chapter-1",
      text: "雨声砸在铁皮棚上，像碎银子落盘。",
      markType: "style",
      note: "环境描写",
      createdAt: "2026-11-25T10:00:00Z",
    },
    {
      exemplarId: "ex-2",
      chapterId: "chapter-2",
      text: "「你以为我没查过账？」他把杯子轻轻放下。".repeat(20),
      markType: "voice",
      note: "压迫对话",
      createdAt: "2026-11-26T10:00:00Z",
    },
  ]

  it("支持 markTypes、category（按 markType 或 note）、topK 与 maxCharsPerItem 截断", async () => {
    const byMarkCategory = await runStyleExemplars(
      "/proj",
      { category: "voice", maxCharsPerItem: 60 },
      { loadStyleExemplars: async () => exemplars },
    )
    expect(byMarkCategory.items).toHaveLength(1)
    expect(byMarkCategory.items[0]?.exemplarId).toBe("ex-2")
    expect(byMarkCategory.items[0]?.truncated).toBe(true)
    expect(byMarkCategory.items[0]?.text.length).toBe(60)

    const byNoteCategory = await runStyleExemplars(
      "/proj",
      { category: "环境" },
      { loadStyleExemplars: async () => exemplars },
    )
    expect(byNoteCategory.items.map((i) => i.exemplarId)).toEqual(["ex-1"])

    const topKRes = await runStyleExemplars(
      "/proj",
      { topK: 1 },
      { loadStyleExemplars: async () => exemplars },
    )
    expect(topKRes.items).toHaveLength(1)
    expect(topKRes.meta).toEqual({ readOnly: true, llmCalls: 0, diskWrites: 0 })
  })

  it("topK 模式不提前硬截断为 2000 字：按原文诚实计算 originalChars 与 truncated，并兼容重复 exemplarId", async () => {
    const longText3000 = "雨".repeat(3000)
    const dupA = "甲".repeat(2600)
    const dupB = "乙".repeat(3100)
    const longExemplars: StyleExemplar[] = [
      {
        exemplarId: "ex-long-3000",
        chapterId: "chapter-10",
        text: longText3000,
        markType: "style",
        note: "长段范例",
        createdAt: "2026-11-26T12:00:00Z",
      },
      {
        exemplarId: "ex-dup",
        chapterId: "chapter-11",
        text: dupA,
        markType: "voice",
        note: "重复ID条目A",
        createdAt: "2026-11-26T11:00:00Z",
      },
      {
        exemplarId: "ex-dup",
        chapterId: "chapter-12",
        text: dupB,
        markType: "pacing",
        note: "重复ID条目B",
        createdAt: "2026-11-26T10:00:00Z",
      },
    ]

    // maxCharsPerItem=3500 -> 返回完整 3000 字，originalChars=3000，truncated=false
    const fullRes = await runStyleExemplars(
      "/proj",
      { topK: 3, maxCharsPerItem: 3500 },
      { loadStyleExemplars: async () => longExemplars },
    )
    expect(fullRes.items).toHaveLength(3)
    const item3000 = fullRes.items.find((i) => i.exemplarId === "ex-long-3000")
    expect(item3000?.text).toBe(longText3000)
    expect(item3000?.text.length).toBe(3000)
    expect(item3000?.originalChars).toBe(3000)
    expect(item3000?.truncated).toBe(false)

    // 重复 exemplarId 各自精确还原原未截断文本
    const dupVoice = fullRes.items.find((i) => i.exemplarId === "ex-dup" && i.markType === "voice")
    const dupPacing = fullRes.items.find((i) => i.exemplarId === "ex-dup" && i.markType === "pacing")
    expect(dupVoice?.text).toBe(dupA)
    expect(dupVoice?.originalChars).toBe(2600)
    expect(dupVoice?.truncated).toBe(false)
    expect(dupPacing?.text).toBe(dupB)
    expect(dupPacing?.originalChars).toBe(3100)
    expect(dupPacing?.truncated).toBe(false)

    // maxCharsPerItem=2000 -> 截断到 2000 字，originalChars 仍为 3000，truncated=true
    const truncRes = await runStyleExemplars(
      "/proj",
      { topK: 3, maxCharsPerItem: 2000 },
      { loadStyleExemplars: async () => longExemplars },
    )
    const truncItem = truncRes.items.find((i) => i.exemplarId === "ex-long-3000")
    expect(truncItem?.text.length).toBe(2000)
    expect(truncItem?.text).toBe(longText3000.slice(0, 2000))
    expect(truncItem?.originalChars).toBe(3000)
    expect(truncItem?.truncated).toBe(true)
  })

  it("损坏文件一律抛脱敏错误 'style exemplars file is corrupt'", async () => {
    await expect(
      runStyleExemplars("/proj", {}, {
        loadStyleExemplars: async () => {
          throw new Error("raw file path C:/secret/style-exemplars.json broken")
        },
      }),
    ).rejects.toThrow(/^style exemplars file is corrupt$/)
  })
})

describe("atomic-read-tools: chapter.search (Watchlist #9 零出网 + 本地补全先过滤后 limit)", () => {
  it("强制传 includeVector:false, rerank:false，本地章节范围过滤在 limit 之前生效，支持 drafts 范围", async () => {
    const searchWikiSpy = vi.fn(async () => [
      {
        path: "/proj/wiki/entities/characters/陈砚.md",
        title: "陈砚",
        snippet: "陈砚持有铜钥匙",
        titleMatch: false,
        score: 99,
        images: [],
      },
    ])

    const chapterContents = new Map<string, string>([
      ["/proj/wiki/chapters/chapter-001.md", "# 第1章\n铜钥匙初次出现。"],
      ["/proj/wiki/chapters/chapter-005.md", "# 第5章\n" + "前文铺垫".repeat(60) + "铜钥匙开启密室" + "后续内容".repeat(60)],
      ["/proj/wiki/chapters/chapter-008.md", "# 第8章\n铜钥匙折断在锁孔里。"],
    ])

    const chRes = await runChapterSearch(
      "/proj",
      { query: "铜钥匙", scope: "chapters", chapterStart: 4, chapterEnd: 6, limit: 1, contextChars: 30 },
      {
        searchWiki: searchWikiSpy,
        listChapters: async () =>
          [...chapterContents.keys()].map((p) => ({ name: p.split("/").pop()!, path: p })),
        readFileText: async (p) => chapterContents.get(p) ?? "",
      },
    )

    expect(searchWikiSpy).toHaveBeenCalledWith("/proj", "铜钥匙", {
      includeVector: false,
      rerank: false,
      topK: 100,
    })
    expect(chRes.results).toHaveLength(1)
    expect(chRes.results[0]?.chapterNumber).toBe(5)
    expect(chRes.results[0]?.snippet).toContain("铜钥匙")
    expect(chRes.results[0]?.snippet.length).toBeLessThanOrEqual(80)
    expect(chRes.meta).toEqual({
      readOnly: true,
      llmCalls: 0,
      diskWrites: 0,
      networkUsed: false,
    })

    // drafts 范围本地扫描 listChapterDrafts，不调用 searchWiki
    searchWikiSpy.mockClear()
    const drafts: ChapterDraft[] = [
      {
        id: "draft_9",
        chapterName: "第9章-余波",
        content: "陈砚把铜钥匙扔进海里。",
        createdAt: 1000,
        status: "draft",
      },
    ]
    const draftRes = await runChapterSearch(
      "/proj",
      { query: "铜钥匙", scope: "drafts" },
      {
        searchWiki: searchWikiSpy,
        listDrafts: async () => drafts,
      },
    )
    expect(searchWikiSpy).not.toHaveBeenCalled()
    expect(draftRes.results).toHaveLength(1)
    expect(draftRes.results[0]?.draftId).toBe("draft_9")
    expect(draftRes.results[0]?.chapterNumber).toBe(9)
  })

  it("拒绝空 query 与倒挂 chapterStart > chapterEnd", async () => {
    await expect(runChapterSearch("/proj", { query: "  " })).rejects.toThrow(/query/)
    await expect(
      runChapterSearch("/proj", { query: "线索", chapterStart: 10, chapterEnd: 5 }),
    ).rejects.toThrow(/chapterStart/)
  })
})

describe("MCP 只读工具边界与降级补充", () => {
  it("foreshadowing.list 覆盖 active/planted、normal 债务过滤及同等级 plantedChapter 排序", async () => {
    const store: ForeshadowingStore = {
      lastUpdated: "2026-12-06T00:00:00Z",
      items: [
        {
          id: "fs-p5",
          name: "伏笔B",
          description: "晚埋设",
          status: "planted",
          plantedChapter: 5,
          advancedChapters: [],
          relatedCharacters: ["林晚"],
          relatedEvents: [],
          notes: "",
        },
        {
          id: "fs-p3",
          name: "伏笔A",
          description: "早埋设",
          status: "planted",
          plantedChapter: 3,
          advancedChapters: [],
          relatedCharacters: ["林晚"],
          relatedEvents: [],
          notes: "",
        },
        {
          id: "fs-adv",
          name: "伏笔C",
          description: "推进中",
          status: "advanced",
          plantedChapter: 1,
          advancedChapters: [6],
          relatedCharacters: ["陈砚"],
          relatedEvents: [],
          notes: "",
        },
      ],
    }

    const activeRes = await runForeshadowingList(
      "/proj",
      { status: "active", currentChapter: 6, debtLevel: "normal" },
      { loadTracker: async () => store },
    )
    expect(activeRes.items.map((i) => i.id)).toContain("fs-adv")

    const plantedRes = await runForeshadowingList(
      "/proj",
      { status: "planted", currentChapter: 6 },
      { loadTracker: async () => store },
    )
    expect(plantedRes.items.map((i) => i.id)).toEqual(["fs-p3", "fs-p5"])
  })

  it("outline.read 校验非法 filename、缺失 chapterNumber 及文件读取失败", async () => {
    await expect(runOutlineRead("/proj", { filename: `${"x".repeat(130)}.md` })).rejects.toThrow()
    await expect(runOutlineRead("/proj", { filename: "outline.txt" })).rejects.toThrow()
    await expect(runOutlineRead("/proj", { filename: ".hidden.md" })).rejects.toThrow()
    await expect(runOutlineRead("/proj", { filename: ".md" })).rejects.toThrow()
    await expect(runOutlineRead("/proj", { window: 1 })).rejects.toThrow()
    await expect(
      runOutlineRead(
        "/proj",
        { filename: "missing.md" },
        {
          readFileText: async () => {
            throw new Error("ENOENT")
          },
        },
      ),
    ).rejects.toThrow(/找不到大纲文件/)
  })

  it("outline.read 覆盖 volume、overview 截断及 chapter_window 降级分支", async () => {
    const model: OutlineModel = {
      schemaVersion: 2,
      updatedAt: "2026-12-06T00:00:00Z",
      volumes: [
        {
          number: 1,
          title: "第一卷",
          arc: "卷一主线",
          chapters: [
            {
              id: "v01c001",
              volume: 1,
              chapter: 1,
              title: "第一章",
              pov: "林晚",
              arc: "开篇",
              entities: ["林晚"],
              foreshadow: { plant: ["fs-1"], payoff: [] },
              constraints: [],
              prose: { goal: "开篇立人设", scenes: ["雨夜入城"], emotion: "紧绷" },
              updatedAt: "2026-12-06T00:00:00Z",
            },
            {
              id: "v01c002",
              volume: 1,
              chapter: 2,
              title: "第二章",
              pov: "陈砚",
              arc: "承接",
              entities: ["陈砚"],
              foreshadow: { plant: [], payoff: ["fs-1"] },
              constraints: [],
              prose: { goal: "初遇对手", scenes: ["茶楼试探"], emotion: "警觉" },
              updatedAt: "2026-12-06T00:00:00Z",
            },
          ],
        },
        {
          number: 2,
          title: "第二卷",
          arc: "卷二次线",
          chapters: [
            {
              id: "v02c003",
              volume: 2,
              chapter: 3,
              title: "第三章",
              pov: "林晚",
              arc: "跨卷",
              entities: [],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "入京", scenes: ["城门盘查"], emotion: "悬疑" },
              updatedAt: "2026-12-06T00:00:00Z",
            },
          ],
        },
      ],
    }

    const volSummaryRes = await runOutlineRead(
      "/proj",
      { volume: 1, includeSummaryOnly: true },
      { loadOutlineModel: async () => ({ model, migratedFrom: null }) },
    )
    expect(volSummaryRes.mode).toBe("volume")
    expect(volSummaryRes.chapters).toHaveLength(2)

    const volFullRes = await runOutlineRead(
      "/proj",
      { volume: 1, includeSummaryOnly: false },
      { loadOutlineModel: async () => ({ model, migratedFrom: null }) },
    )
    expect(volFullRes.mode).toBe("volume")
    expect(volFullRes.chapters).toHaveLength(2)

    const windowRes = await runOutlineRead(
      "/proj",
      { chapterNumber: 2, window: 1, volume: 1 },
      {
        loadOutlineModel: async () => ({ model, migratedFrom: null }),
        readChapterOutlineDirect: async () => {
          throw new Error("direct outline missing")
        },
      },
    )
    expect(windowRes.mode).toBe("chapter_window")
    expect(windowRes.range).toEqual({ start: 1, end: 3 })
    expect(windowRes.chapters?.map((c) => c.chapter)).toEqual([1, 2])
    expect(windowRes.directMarkdown).toBeNull()

    const longOutline = "总纲正文".repeat(5000)
    const overviewTruncated = await runOutlineRead(
      "/proj",
      {},
      {
        loadOutlineModel: async () => ({ model: null, migratedFrom: null }),
        listDirectory: async () => [
          { name: "总纲.md", path: "/proj/大纲/总纲.md", is_dir: false },
          { name: "notes.txt", path: "/proj/大纲/notes.txt", is_dir: false },
        ],
        readFileText: async () => longOutline,
      },
    )
    expect(overviewTruncated.mode).toBe("overview")
    expect(overviewTruncated.modelLoaded).toBe(false)
    expect(overviewTruncated.modelError).toBeNull()
    expect(overviewTruncated.outlineFiles.map((f) => f.name)).toEqual(["总纲.md"])
    expect(overviewTruncated.primaryMarkdown).toHaveLength(16_000)

    const overviewReadFail = await runOutlineRead(
      "/proj",
      {},
      {
        loadOutlineModel: async () => {
          throw new Error("model broken")
        },
        listDirectory: async () => [
          { name: "总纲.md", path: "/proj/大纲/总纲.md", is_dir: false },
        ],
        readFileText: async () => {
          throw new Error("read broken")
        },
      },
    )
    expect(overviewReadFail.mode).toBe("overview")
    expect(overviewReadFail.modelLoaded).toBe(false)
    expect(overviewReadFail.modelError).toBe("outline-model.json 读取失败")
    expect(overviewReadFail.primaryMarkdown).toBeNull()

    const overviewListFail = await runOutlineRead(
      "/proj",
      {},
      {
        loadOutlineModel: async () => ({ model: null, migratedFrom: null }),
        listDirectory: async () => {
          throw new Error("dir broken")
        },
      },
    )
    expect(overviewListFail.mode).toBe("overview")
    expect(overviewListFail.modelLoaded).toBe(false)
    expect(overviewListFail.outlineFiles).toEqual([])
    expect(overviewListFail.primaryMarkdown).toBeNull()
  })

  it("Wave A: outline.read 区分主/归档大纲并返回缺失 goal/伏笔/约束元数据诊断", async () => {
    const model: OutlineModel = {
      schemaVersion: 2,
      updatedAt: "2026-12-20",
      volumes: [
        {
          number: 1,
          title: "第一卷",
          arc: "起",
          chapters: [
            {
              id: "v01c001",
              volume: 1,
              chapter: 1,
              title: "第一章",
              pov: "林舟",
              arc: "起",
              entities: ["林舟"],
              foreshadow: { plant: ["玉佩"], payoff: [] },
              constraints: ["禁暴露"],
              prose: { goal: "开局", scenes: [], emotion: "紧张" },
              updatedAt: "2026-12-20",
            },
            {
              id: "v01c002",
              volume: 1,
              chapter: 2,
              title: "第二章",
              pov: "林舟",
              arc: "承",
              entities: [],
              foreshadow: { plant: [], payoff: [] },
              constraints: [],
              prose: { goal: "", scenes: [], emotion: "" },
              updatedAt: "2026-12-20",
            },
          ],
        },
      ],
    }
    const res = await runOutlineRead(
      "/proj",
      { includeSummaryOnly: true },
      {
        loadOutlineModel: async () => ({ model, migratedFrom: null }),
        listDirectory: async () => [
          { name: "story-outline.md", path: "/proj/wiki/outlines/story-outline.md", is_dir: false },
          { name: "old.md", path: "/proj/wiki/outlines/archive/old.md", is_dir: false },
        ],
        readFileText: async () => "# 总纲",
      },
    )
    expect(res.primaryOutlineFiles.map((f) => f.name)).toEqual(["story-outline.md"])
    expect(res.archivedOutlineFiles.map((f) => f.name)).toEqual(["old.md"])
    expect(res.archivedCount).toBe(1)
    expect(res.usedArchivedFallback).toBe(false)
    expect(res.parseDiagnostics.missingGoalChapters).toEqual([2])
    expect(res.parseDiagnostics.missingForeshadowChapters).toEqual([2])
    expect(res.parseDiagnostics.missingConstraintChapters).toEqual([2])
  })

  it("character.read 覆盖参数校验、灵韵投影、搜索过滤、分页与降级警告", async () => {
    await expect(runCharacterRead("/proj", { name: "" })).rejects.toThrow()
    await expect(runCharacterRead("/proj", { name: "   " })).rejects.toThrow()
    await expect(runCharacterRead("/proj", { name: "名".repeat(130) })).rejects.toThrow()

    const longBio = `# 林晚\n${"细节".repeat(11000)}`
    const relLin: Record<string, string> = { 陈砚: "同门" }
    const relChen: Record<string, string> = { 林晚: "同门" }
    const stateStore = {
      lastUpdated: "2026-12-06T00:00:00Z",
      characters: [
        {
          characterName: "林晚",
          currentLocation: "青云观",
          status: "受伤",
          abilities: ["青锋剑诀"],
          equipment: ["青锋剑"],
          relationships: relLin,
          lastUpdatedChapter: 5,
          lastUpdatedAt: "2026-12-06T00:00:00Z",
          isAlive: true,
        },
        {
          characterName: "陈砚",
          currentLocation: "长安",
          status: "健康",
          abilities: ["算筹"],
          equipment: ["青锋令"],
          relationships: relChen,
          lastUpdatedChapter: 5,
          lastUpdatedAt: "2026-12-06T00:00:00Z",
          isAlive: true,
        },
      ],
    }

    const fullRes = await runCharacterRead(
      "/proj",
      { query: "青锋", includeAura: true, offset: 0, limit: 1 },
      {
        loadCharacterStates: async () => stateStore,
        listBindableNovelCharacters: async () => ["林晚", "陈砚"],
        getCharacterAuraBindings: async () => [
          { characterName: "林晚", auraId: "aura_lin", aliases: ["阿晚"] },
          { characterName: "陈砚", auraId: "aura_missing", aliases: ["砚台"] },
        ],
        listCharacterAuras: async () => [
          {
            id: "aura_lin",
            builtIn: false,
            name: "孤绝剑意",
            sourceNote: "",
            corpus: "",
            styleDescription: "冷峻",
            behaviorRules: "守门规",
            boundaries: "不伤无辜",
            notes: "",
            expressionDna: "冷峻简短",
            mentalModel: "先守后攻",
            decisionHeuristics: "不轻信外人",
            valueAntiPatterns: "背信弃义",
            honestyBoundaries: "不隐瞒师门",
          },
        ],
        listEntityFiles: async () => [
          { name: "林晚", path: "/proj/wiki/entities/characters/林晚.md" },
          { name: "陈砚", path: "/proj/wiki/entities/factions/陈砚.md" },
        ],
        readFileText: async (filePath) => {
          if (filePath.includes("林晚")) {
            return longBio
          }
          if (filePath.includes("陈砚")) {
            return "# 陈砚简介"
          }
          throw new Error("unexpected read")
        },
      },
    )
    expect(fullRes.total).toBe(2)
    expect(fullRes.hasMore).toBe(true)
    expect(fullRes.characters).toHaveLength(1)

    const linRes = await runCharacterRead(
      "/proj",
      { name: "林晚", includeAura: true },
      {
        loadCharacterStates: async () => stateStore,
        listBindableNovelCharacters: async () => ["林晚", "陈砚"],
        getCharacterAuraBindings: async () => [
          { characterName: "林晚", auraId: "aura_lin", aliases: ["阿晚"] },
        ],
        listCharacterAuras: async () => [
          {
            id: "aura_lin",
            builtIn: false,
            name: "孤绝剑意",
            sourceNote: "",
            corpus: "",
            styleDescription: "冷峻",
            behaviorRules: "守门规",
            boundaries: "不伤无辜",
            notes: "",
            expressionDna: "冷峻简短",
            mentalModel: "先守后攻",
            decisionHeuristics: "不轻信外人",
            valueAntiPatterns: "背信弃义",
            honestyBoundaries: "不隐瞒师门",
          },
        ],
        listEntityFiles: async () => [
          { name: "林晚", path: "/proj/wiki/entities/characters/林晚.md" },
        ],
        readFileText: async () => longBio,
      },
    )
    expect(linRes.characters[0]?.name).toBe("林晚")
    expect(linRes.characters[0]?.aura?.aura?.name).toBe("孤绝剑意")

    const auraQueryRes = await runCharacterRead(
      "/proj",
      { query: "孤绝剑意", includeAura: true },
      {
        loadCharacterStates: async () => stateStore,
        listBindableNovelCharacters: async () => ["林晚"],
        getCharacterAuraBindings: async () => [
          { characterName: "林晚", auraId: "aura_lin", aliases: ["阿晚"] },
        ],
        listCharacterAuras: async () => [
          {
            id: "aura_lin",
            builtIn: false,
            name: "孤绝剑意",
            sourceNote: "",
            corpus: "",
            styleDescription: "",
            behaviorRules: "",
            boundaries: "",
            notes: "",
            expressionDna: "冷峻简短",
            mentalModel: "先守后攻",
            decisionHeuristics: "不轻信外人",
            valueAntiPatterns: "背信弃义",
            honestyBoundaries: "不隐瞒师门",
          },
        ],
        listEntityFiles: async () => [],
      },
    )
    expect(auraQueryRes.characters[0]?.name).toBe("林晚")
    expect(auraQueryRes.characters[0]?.aura?.aura?.name).toBe("孤绝剑意")

    const failReadRes = await runCharacterRead(
      "/proj",
      { name: "陈砚" },
      {
        loadCharacterStates: async () => stateStore,
        listBindableNovelCharacters: async () => ["陈砚"],
        getCharacterAuraBindings: async () => [{ characterName: "陈砚", auraId: "missing" }],
        listCharacterAuras: async () => [],
        listEntityFiles: async () => [
          { name: "陈砚", path: "/proj/wiki/entities/characters/陈砚.md" },
        ],
        readFileText: async () => {
          throw new Error("disk error")
        },
      },
    )
    expect(failReadRes.characters[0]?.aura).toEqual({
      binding: { characterName: "陈砚", auraId: "missing" },
      aura: null,
    })
    expect(failReadRes.warnings.some((w) => w.includes("角色实体文件读取失败"))).toBe(true)

    const degradedRes = await runCharacterRead(
      "/proj",
      { includeAura: true },
      {
        loadCharacterStates: async () => {
          throw new Error("states fail")
        },
        listBindableNovelCharacters: async () => {
          throw new Error("chars fail")
        },
        getCharacterAuraBindings: async () => {
          throw new Error("bindings fail")
        },
        listCharacterAuras: async () => {
          throw new Error("auras fail")
        },
        listEntityFiles: async () => {
          throw new Error("entities fail")
        },
      },
    )
    expect(degradedRes.characters).toEqual([])
    expect(degradedRes.warnings.length).toBeGreaterThanOrEqual(4)
  })

  it("style.exemplars 校验 markTypes、chapterId 与 unranked 分页边界", async () => {
    await expect(runStyleExemplars("/proj", { markTypes: [] })).rejects.toThrow()
    await expect(runStyleExemplars("/proj", { markTypes: ["bad"] })).rejects.toThrow()

    const exemplars: StyleExemplar[] = [
      {
        exemplarId: "ex-1",
        chapterId: "ch-1",
        text: "夜雨敲窗，灯影摇曳。",
        markType: "style",
        note: "环境描写",
        createdAt: "not-a-date",
      },
      {
        exemplarId: "ex-2",
        chapterId: "ch-1",
        text: "他低声道：走吧。",
        markType: "voice",
        note: "人物对话",
        createdAt: "2026-12-06T00:00:00Z",
      },
      {
        exemplarId: "ex-3",
        chapterId: "ch-2",
        text: "另一章节奏。",
        markType: "pacing",
        createdAt: "2026-12-05T00:00:00Z",
      },
    ]

    const unrankedRes = await runStyleExemplars(
      "/proj",
      { markTypes: ["style", "voice", "style"], chapterId: "ch-1", offset: 1, limit: 1 },
      { loadStyleExemplars: async () => exemplars },
    )
    expect(unrankedRes.total).toBe(3)
    expect(unrankedRes.items).toHaveLength(1)

    const missCatRes = await runStyleExemplars(
      "/proj",
      { category: "不存在分类", topK: 2 },
      { loadStyleExemplars: async () => exemplars },
    )
    expect(missCatRes.items).toEqual([])
  })

  it("chapter.search 覆盖多 scope、本地与 wiki 合并及失败降级", async () => {
    await expect(runChapterSearch("/proj", { query: "剑气", scope: "bad" })).rejects.toThrow()

    const wikiFixture = [
      {
        path: "/proj/wiki/chapters/ch_007_notes.md",
        title: "旧标题",
        titleMatch: false,
        snippet: "wiki 命中",
        score: 0.99,
        images: [],
      },
      {
        path: "/proj/wiki/entities/林晚.md",
        title: "林晚",
        titleMatch: true,
        snippet: "实体命中 青锋",
        score: 0.7,
        images: [],
      },
      {
        path: "/proj/wiki/outlines/卷一.md",
        title: "卷一",
        titleMatch: false,
        snippet: "大纲命中 青锋",
        score: 0.6,
        images: [],
      },
      {
        path: "/proj/wiki/memory/因果账本.md",
        title: "因果账本",
        titleMatch: false,
        snippet: "记忆命中",
        score: 0.5,
        images: [],
      },
      {
        path: "/proj/wiki/misc/设定补充.md",
        title: "设定补充",
        titleMatch: false,
        snippet: "杂项设定",
        score: 0.4,
        images: [],
      },
    ]

    const expectedKindsByScope = {
      all: ["chapter", "entity", "outline", "memory", "wiki"],
      entities: ["entity"],
      outlines: ["outline"],
      memory: ["memory"],
    } as const

    for (const scope of ["all", "entities", "outlines", "memory"] as const) {
      const res = await runChapterSearch(
        "/proj",
        { query: "青锋 断桥", scope, chapterStart: 1, chapterEnd: 10 },
        {
          searchWiki: async () => wikiFixture,
        },
      )
      expect(res.results.map((r) => r.sourceKind)).toEqual(expectedKindsByScope[scope])
    }

    const chapterScopeRes = await runChapterSearch(
      "/proj",
      { query: "青锋 断桥", scope: "chapters", chapterStart: 1, chapterEnd: 10 },
      {
        listChapters: async () => [
          { name: "ch_007_notes.md", path: "/proj/wiki/chapters/ch_007_notes.md" },
          { name: "第8章.md", path: "/proj/wiki/chapters/第8章.md" },
          { name: "第20章.md", path: "/proj/wiki/chapters/第20章.md" },
        ],
        readFileText: async (filePath) => {
          if (filePath.includes("第8章")) {
            throw new Error("chapter unreadable")
          }
          if (filePath.includes("ch_007_notes")) {
            return "---\ntitle: 雨夜断桥\n---\n前文铺垫青锋与断桥伏笔。"
          }
          return "超出范围内容 青锋"
        },
        searchWiki: async () => wikiFixture,
      },
    )
    expect(chapterScopeRes.results).toHaveLength(1)
    expect(chapterScopeRes.results[0]).toMatchObject({
      sourceKind: "chapter",
      chapterNumber: 7,
      title: "雨夜断桥",
    })
    expect(chapterScopeRes.results[0]?.score).toBeGreaterThan(0.99)
    expect(chapterScopeRes.results[0]?.snippet).toContain("青锋与断桥")

    const draftScopeRes = await runChapterSearch(
      "/proj",
      { query: "青锋 断桥", scope: "drafts", chapterStart: 1, chapterEnd: 10 },
      {
        listDrafts: async () => [
          {
            id: "d_in_range",
            chapterName: "第5章：第五章草稿",
            content: "这里藏着断桥线索",
            createdAt: 1000,
            status: "draft",
          },
          {
            id: "d_out_range",
            chapterName: "第15章：第十五章草稿",
            content: "青锋与断桥",
            createdAt: 2000,
            status: "draft",
          },
          {
            id: "d_miss",
            chapterName: "第3章：第三章草稿",
            content: "无关内容",
            createdAt: 3000,
            status: "draft",
          },
        ],
      },
    )
    expect(draftScopeRes.results).toHaveLength(1)
    expect(draftScopeRes.results[0]).toMatchObject({
      sourceKind: "draft",
      draftId: "d_in_range",
      chapterNumber: 5,
      title: "第5章：第五章草稿",
    })
    expect(draftScopeRes.results[0]?.snippet).toContain("断桥")

    const degradedWikiSearch = await runChapterSearch(
      "/proj",
      { query: "青锋", scope: "all" },
      {
        searchWiki: async () => {
          throw new Error("wiki fail")
        },
      },
    )
    expect(degradedWikiSearch.results).toEqual([])

    const degradedChapterSearch = await runChapterSearch(
      "/proj",
      { query: "青锋", scope: "chapters" },
      {
        listChapters: async () => {
          throw new Error("list chapters fail")
        },
        searchWiki: async () => {
          throw new Error("wiki fail")
        },
      },
    )
    expect(degradedChapterSearch.results).toEqual([])
  })
})
