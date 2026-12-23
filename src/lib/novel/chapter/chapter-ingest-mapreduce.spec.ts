// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it, vi } from "vitest"
import {
  MAP_REDUCE_CHAR_THRESHOLD,
  MAP_REDUCE_MAX_CONCURRENCY,
  isTruncatedFinishReason,
  mergeChunkSnapshotsDeterministic,
  runBoundedConcurrency,
  splitLongChapterForMapReduce,
} from "./chapter-ingest-mapreduce"
import type { ChapterSnapshot } from "./chapter-ingest-types"

function makeSnapshot(overrides: Partial<ChapterSnapshot> = {}): ChapterSnapshot {
  return {
    chapterId: "chapter-10",
    chapterNumber: 10,
    summary: "初始摘要",
    characters: [],
    characterAliases: {},
    locations: [],
    organizations: [],
    items: [],
    events: [],
    characterStateChanges: [],
    relationshipChanges: [],
    knowledgeChanges: [],
    foreshadowingChanges: [],
    newCanonFacts: [],
    timelineEvents: [],
    conflicts: [],
    endingHook: "",
    graphNodes: [],
    graphEdges: [],
    entityIsNew: {},
    validationWarnings: [],
    ...overrides,
  }
}

describe("chapter-ingest-mapreduce (W1-7)", () => {
  it("isTruncatedFinishReason 精准识别截断原因", () => {
    expect(isTruncatedFinishReason("length")).toBe(true)
    expect(isTruncatedFinishReason("MAX_TOKENS")).toBe(true)
    expect(isTruncatedFinishReason("max_output_tokens")).toBe(true)
    expect(isTruncatedFinishReason("stop")).toBe(false)
    expect(isTruncatedFinishReason(null)).toBe(false)
    expect(isTruncatedFinishReason(undefined)).toBe(false)
  })

  it("splitLongChapterForMapReduce 处理空文本、短文、超长多段、超长单段句界切分与无标点硬切", () => {
    expect(splitLongChapterForMapReduce("   ")).toEqual([])
    const shortChunks = splitLongChapterForMapReduce("短章正文", 1000)
    expect(shortChunks).toHaveLength(1)
    expect(shortChunks[0]).toEqual({ index: 0, total: 1, text: "短章正文" })

    // 超长章（> 30,000 字）按段落切分
    const para = "林渊沿着古道前行，夜色深沉。".repeat(40)
    const longChapter = Array.from({ length: 65 }, (_, i) => `第${i + 1}段：${para}`).join("\n\n")
    expect(longChapter.length).toBeGreaterThan(MAP_REDUCE_CHAR_THRESHOLD * 2)
    const chunks = splitLongChapterForMapReduce(longChapter, 8000)
    expect(chunks.length).toBeGreaterThanOrEqual(4)
    expect(chunks.every((c, idx) => c.index === idx && c.total === chunks.length)).toBe(true)

    // 超长无双换行单段：先按 \n，再按句界，再对无标点长串硬切（含空缓冲直接无标点超长串 + 短句缓冲后紧接超长无标点串）
    const singleLongLine = [
      "林渊挥剑斩断铁链。".repeat(35),
      "乙".repeat(280),
      `短引子。${"甲".repeat(320)}`,
      "第一短行文本内容",
      "第二短行文本内容",
      "第三短行文本内容",
    ].join("\n")
    const lineChunks = splitLongChapterForMapReduce(singleLongLine, 250)
    expect(lineChunks.length).toBeGreaterThanOrEqual(5)
    expect(lineChunks.every((c) => c.text.length <= 250)).toBe(true)
    expect(lineChunks.map((c) => c.text).join("\n")).toContain("短引子。")
  })

  it("Markdown 表格跨分片自动续写表头与分隔行", () => {
    const header = "| 角色 | 境界 | 所属宗门 |"
    const sep = "| --- | --- | --- |"
    const rows = Array.from({ length: 18 }, (_, i) => `| 弟子${i + 1} | 筑基第${i + 1}层 | 青云剑宗外门长老直系 |`)
    const tableMd = [header, sep, ...rows].join("\n")
    const chunks = splitLongChapterForMapReduce(tableMd, 240)
    expect(chunks.length).toBeGreaterThanOrEqual(3)
    for (const chunk of chunks) {
      const lines = chunk.text.split("\n")
      expect(lines[0]).toBe(header)
      expect(lines[1]).toBe(sep)
      expect(lines.length).toBeGreaterThanOrEqual(3)
    }
  })

  it("runBoundedConcurrency 严格限制并发上限 <= 4 且保序输出", async () => {
    expect(await runBoundedConcurrency([], 4, async () => 1)).toEqual([])

    let inFlight = 0
    let maxInFlight = 0
    const inputs = [1, 2, 3, 4, 5, 6, 7, 8]
    const worker = vi.fn(async (n: number) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 5))
      inFlight -= 1
      return n * 10
    })

    const out = await runBoundedConcurrency(inputs, 10, worker)
    expect(out).toEqual([10, 20, 30, 40, 50, 60, 70, 80])
    expect(maxInFlight).toBeLessThanOrEqual(MAP_REDUCE_MAX_CONCURRENCY)
  })

  it("mergeChunkSnapshotsDeterministic 传递归并别名、slug 去重事实/边/模态事实与 Details", () => {
    const c1 = makeSnapshot({
      summary: "林渊潜入旧城",
      characters: ["阿渊", "陈默", "  "],
      characterAliases: { 陈默: ["老陈", "陈默"], 阿渊: ["小渊"], "  ": ["忽略"] },
      events: ["潜入旧城"],
      newCanonFacts: ["旧城地下藏有青铜门"],
      beliefFacts: [{ subject: "林渊", predicate: "怀疑", object: "陈默隐瞒了钥匙下落" }],
      hypothesisFacts: [{ subject: "陈默", predicate: "推测", object: "机关三日后开启" }],
      graphEdges: ["林渊->怀疑->陈默"],
      endingHook: "前半段悬念",
      characterDetails: {
        林渊: { identity: "剑客", faction: "", goals: "寻钥匙", arcChange: "" },
        "  ": { identity: "应忽略", faction: "", goals: "", arcChange: "" },
      },
      locationDetails: { 青铜殿: { region: "旧城地下", type: "遗迹", controller: "未知", hiddenInfo: "" } },
      organizationDetails: { 青云宗: { leader: "宗主", members: "林渊", goals: "守门", resources: "" } },
      itemDetails: { 青铜钥匙: { holder: "林渊", previousHolders: "", abilities: "开启石门", limitations: "", origin: "" } },
      eventDetails: { 潜入旧城: { cause: "寻钥匙", process: "夜探古城", relatedForeshadowing: "", relatedConflicts: "", followUpItems: "" } },
    })
    const c2 = makeSnapshot({
      summary: "林渊潜入旧城",
      characters: ["林渊", "苏晴"],
      characterAliases: { 林渊: ["阿渊", "林师兄", ""] },
      events: ["潜入旧城", "开启青铜门"],
      newCanonFacts: ["旧城地下藏有青铜门", "青铜门需双钥齐插"],
      beliefFacts: [
        { subject: "林渊", predicate: "怀疑", object: "陈默隐瞒了钥匙下落" },
        { subject: " ", predicate: "认为", object: "空主体应忽略" },
      ],
      hypothesisFacts: [{ subject: "陈默", predicate: "推测", object: "机关三日后开启" }],
      graphEdges: ["林渊->怀疑->陈默", "林渊->持有->青铜钥匙"],
      endingHook: "石门后传出熟悉脚步声",
      characterDetails: {
        林渊: { identity: "流亡剑客", faction: "青云宗", goals: "", arcChange: "决意反击" },
      },
    })
    const c3 = makeSnapshot({
      summary: "",
      characters: ["  "],
      characterAliases: undefined,
      locations: undefined as unknown as string[],
      endingHook: "",
    })

    const merged = mergeChunkSnapshotsDeterministic(10, [c1, c2, c3])
    expect(merged.chapterId).toBe("chapter-10")
    expect(merged.chapterNumber).toBe(10)
    // 阿渊及其原有别名小渊已被传递归并入正式名林渊
    expect(merged.characters).toContain("林渊")
    expect(merged.characters).not.toContain("阿渊")
    expect(merged.characterAliases?.["林渊"]).toEqual(expect.arrayContaining(["阿渊", "小渊", "林师兄"]))
    expect(merged.events).toEqual(["潜入旧城", "开启青铜门"])
    expect(merged.newCanonFacts).toEqual(["旧城地下藏有青铜门", "青铜门需双钥齐插"])
    expect(merged.beliefFacts).toHaveLength(1)
    expect(merged.hypothesisFacts).toHaveLength(1)
    expect(merged.graphEdges).toEqual(["林渊->怀疑->陈默", "林渊->持有->青铜钥匙"])
    expect(merged.endingHook).toBe("石门后传出熟悉脚步声")
    expect(merged.characterDetails?.["林渊"]).toEqual({
      identity: "剑客",
      faction: "青云宗",
      goals: "寻钥匙",
      arcChange: "决意反击",
    })
    expect(merged.locationDetails?.["青铜殿"]).toBeDefined()
    expect(merged.organizationDetails?.["青云宗"]).toBeDefined()
    expect(merged.itemDetails?.["青铜钥匙"]).toBeDefined()
    expect(merged.eventDetails?.["潜入旧城"]).toBeDefined()

    // 空分片与无 endingHook 边界 + 双向循环别名归并防自指
    const emptyMerged = mergeChunkSnapshotsDeterministic(11, [c3])
    expect(emptyMerged.endingHook).toBe("")
    expect(emptyMerged.characterDetails).toBeUndefined()

    const loopA = makeSnapshot({ characters: ["阿渊"], characterAliases: { 阿渊: ["林渊", "小渊"] } })
    const loopB = makeSnapshot({ characters: ["林渊"], characterAliases: { 林渊: ["阿渊"] } })
    const loopMerged = mergeChunkSnapshotsDeterministic(12, [loopA, loopB])
    expect(loopMerged.characters).toEqual(["阿渊"])
    expect(loopMerged.characterAliases?.["阿渊"]).not.toContain("阿渊")
  })
})
