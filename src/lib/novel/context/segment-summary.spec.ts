/**
 * segment-summary 行为测试（新建：此前无专属 spec）。
 *
 * 覆盖：纯函数（segmentIndexForChapter/segmentRange/group/build/getLatest/
 * filePath）全分支 + 薄持久层（load 降级/save best-effort）全分支。
 * 零 LLM；文件 IO 经 @/commands/fs mock。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  SEGMENT_SIZE,
  SEGMENT_SUMMARIES_FILE,
  buildSegmentSummaryInput,
  formatSegmentSummariesForContext,
  getLatestSegmentSummaryText,
  groupChapterNumbersBySegment,
  loadSegmentSummaries,
  loadSegmentSummariesStrict,
  saveSegmentSummaries,
  saveSegmentSummariesChecked,
  segmentIndexForChapter,
  segmentRange,
  segmentSummariesFilePath,
  type SegmentSummaries,
} from "./segment-summary"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn<(path: string) => Promise<string>>(),
  writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(),
  createDirectory: vi.fn<(path: string) => Promise<void>>(),
}))
vi.mock("@/commands/fs", async () => {
  const actual = await vi.importActual<typeof import("@/commands/fs")>("@/commands/fs")
  return { ...actual, ...fsMocks }
})

beforeEach(() => {
  vi.clearAllMocks()
  fsMocks.createDirectory.mockResolvedValue(undefined)
  fsMocks.writeFileAtomic.mockResolvedValue(undefined)
})

describe("segmentIndexForChapter", () => {
  it("按 SEGMENT_SIZE=10 分段", () => {
    expect(SEGMENT_SIZE).toBe(10)
    expect(segmentIndexForChapter(1)).toBe(0)
    expect(segmentIndexForChapter(10)).toBe(0)
    expect(segmentIndexForChapter(11)).toBe(1)
    expect(segmentIndexForChapter(25)).toBe(2)
  })

  it("非法章号归 0 段（0/负数/NaN/Infinity/非数字）", () => {
    for (const bad of [0, -3, NaN, Infinity, -Infinity]) {
      expect(segmentIndexForChapter(bad)).toBe(0)
    }
  })

  it("小数章号先取整再分段", () => {
    expect(segmentIndexForChapter(10.9)).toBe(0)
    expect(segmentIndexForChapter(11.2)).toBe(1)
  })
})

describe("segmentRange", () => {
  it("段索引映射到 1-based 闭区间", () => {
    expect(segmentRange(0)).toEqual({ startChapter: 1, endChapter: 10 })
    expect(segmentRange(2)).toEqual({ startChapter: 21, endChapter: 30 })
  })

  it("非法索引归 0 段（负数/NaN/小数取整）", () => {
    expect(segmentRange(-1)).toEqual({ startChapter: 1, endChapter: 10 })
    expect(segmentRange(NaN)).toEqual({ startChapter: 1, endChapter: 10 })
    expect(segmentRange(1.9)).toEqual({ startChapter: 11, endChapter: 20 })
  })
})

describe("groupChapterNumbersBySegment", () => {
  it("空输入得空 Map", () => {
    expect(groupChapterNumbersBySegment([]).size).toBe(0)
  })

  it("跨段分组且段内升序（不突变入参）", () => {
    const input = [25, 3, 11, 1, 10]
    const groups = groupChapterNumbersBySegment(input)
    expect(input).toEqual([25, 3, 11, 1, 10])
    expect([...groups.entries()]).toEqual([
      [2, [25]],
      [0, [1, 3, 10]],
      [1, [11]],
    ])
  })

  it("非法章号落 0 段", () => {
    const groups = groupChapterNumbersBySegment([0, -5, 2])
    expect(groups.get(0)).toEqual([-5, 0, 2])
  })
})

describe("buildSegmentSummaryInput", () => {
  it("空/全空白输入返回空串", () => {
    expect(buildSegmentSummaryInput([])).toBe("")
    expect(buildSegmentSummaryInput([{ chapterNumber: 1, summary: "   " }])).toBe("")
    expect(buildSegmentSummaryInput([{ chapterNumber: NaN, summary: "x" }])).toBe("")
    expect(buildSegmentSummaryInput([{ chapterNumber: 0, summary: "x" }])).toBe("")
  })

  it("单章段只取一次", () => {
    expect(buildSegmentSummaryInput([{ chapterNumber: 3, summary: "开篇" }])).toBe(
      "【段0 第1-10章】第3章：开篇",
    )
  })

  it("多章段取首尾拼入，多段按段序排列", () => {
    const out = buildSegmentSummaryInput([
      { chapterNumber: 12, summary: "尾" },
      { chapterNumber: 2, summary: "中" },
      { chapterNumber: 11, summary: "首" },
      { chapterNumber: 1, summary: "头" },
    ])
    expect(out).toBe(
      [
        "【段0 第1-10章】首第1章：头｜尾第2章：中",
        "【段1 第11-20章】首第11章：首｜尾第12章：尾",
      ].join("\n"),
    )
  })

  it("同章号重复条目走单次格式", () => {
    const out = buildSegmentSummaryInput([
      { chapterNumber: 5, summary: "甲" },
      { chapterNumber: 5, summary: "乙" },
    ])
    expect(out).toBe("【段0 第1-10章】第5章：甲")
  })

  it("非法条目被过滤、合法条目保留", () => {
    const out = buildSegmentSummaryInput([
      { chapterNumber: -1, summary: "坏" },
      { chapterNumber: 7, summary: "" },
      { chapterNumber: 7, summary: "好" },
    ])
    expect(out).toBe("【段0 第1-10章】第7章：好")
  })
})

describe("getLatestSegmentSummaryText", () => {
  it("空表/null/非对象返回空串", () => {
    expect(getLatestSegmentSummaryText(null)).toBe("")
    expect(getLatestSegmentSummaryText(undefined)).toBe("")
    expect(getLatestSegmentSummaryText({})).toBe("")
    expect(getLatestSegmentSummaryText("x" as unknown as SegmentSummaries)).toBe("")
  })

  it("取最大数字 key；非数字 key 被忽略；非字符串值回空串", () => {
    expect(getLatestSegmentSummaryText({ "2": "新", "10": "最新", abc: "杂", "1": "旧" })).toBe("最新")
    expect(getLatestSegmentSummaryText({ "0": 42 } as unknown as SegmentSummaries)).toBe("")
  })
})

describe("持久层", () => {
  it("segmentSummariesFilePath 拼出运行期路径", () => {
    const p = segmentSummariesFilePath("/proj")
    expect(p.endsWith(`/${SEGMENT_SUMMARIES_FILE}`)).toBe(true)
    expect(p).toContain(".novel/segment-summaries.json")
  })

  it("load：缺失/空/非法/数组 → {}", async () => {
    fsMocks.readFile.mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
    await expect(loadSegmentSummaries("/proj")).resolves.toEqual({})
    fsMocks.readFile.mockResolvedValueOnce("")
    await expect(loadSegmentSummaries("/proj")).resolves.toEqual({})
    fsMocks.readFile.mockResolvedValueOnce("   ")
    await expect(loadSegmentSummaries("/proj")).resolves.toEqual({})
    fsMocks.readFile.mockResolvedValueOnce("{bad json")
    await expect(loadSegmentSummaries("/proj")).resolves.toEqual({})
    fsMocks.readFile.mockResolvedValueOnce("[1,2]")
    await expect(loadSegmentSummaries("/proj")).resolves.toEqual({})
  })

  it("load：只保留字符串值", async () => {
    fsMocks.readFile.mockResolvedValueOnce(JSON.stringify({ "0": "甲", "1": 42, "2": null, "3": "乙" }))
    await expect(loadSegmentSummaries("/proj")).resolves.toEqual({ "0": "甲", "3": "乙" })
  })

  it("load：命中文件路径", async () => {
    fsMocks.readFile.mockResolvedValueOnce("{}")
    await loadSegmentSummaries("/proj")
    expect(fsMocks.readFile).toHaveBeenCalledWith(segmentSummariesFilePath("/proj"))
  })

  it("DEF-W2-071: loadSegmentSummariesStrict 仅 ENOENT/空文件返回 {}，非 ENOENT/损坏 JSON/非对象抛错", async () => {
    fsMocks.readFile.mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
    await expect(loadSegmentSummariesStrict("/proj")).resolves.toEqual({})
    fsMocks.readFile.mockResolvedValueOnce("   ")
    await expect(loadSegmentSummariesStrict("/proj")).resolves.toEqual({})
    fsMocks.readFile.mockRejectedValueOnce(new Error("EACCES: denied"))
    await expect(loadSegmentSummariesStrict("/proj")).rejects.toThrow(/EACCES/)
    fsMocks.readFile.mockResolvedValueOnce("{broken")
    await expect(loadSegmentSummariesStrict("/proj")).rejects.toThrow(/段摘要文件损坏/)
    fsMocks.readFile.mockResolvedValueOnce("[1,2]")
    await expect(loadSegmentSummariesStrict("/proj")).rejects.toThrow(/段摘要文件格式非法/)
  })

  it("save：建目录 + 原子写 JSON；失败吞掉不抛", async () => {
    await saveSegmentSummaries("/proj", { "0": "甲" })
    expect(fsMocks.createDirectory).toHaveBeenCalledWith(expect.stringContaining(".novel"))
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledWith(
      segmentSummariesFilePath("/proj"),
      JSON.stringify({ "0": "甲" }, null, 2),
    )
    fsMocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk full"))
    await expect(saveSegmentSummaries("/proj", {})).resolves.toBeUndefined()
    fsMocks.createDirectory.mockRejectedValueOnce(new Error("no perm"))
    await expect(saveSegmentSummaries("/proj", {})).resolves.toBeUndefined()
  })

  it("saveSegmentSummariesChecked：写入成功返回 true；建目录或原子写失败返回 false", async () => {
    await expect(saveSegmentSummariesChecked("/proj", { "0": "甲" })).resolves.toBe(true)
    expect(fsMocks.createDirectory).toHaveBeenCalledWith(expect.stringContaining(".novel"))
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledWith(
      segmentSummariesFilePath("/proj"),
      JSON.stringify({ "0": "甲" }, null, 2),
    )

    fsMocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk full"))
    await expect(saveSegmentSummariesChecked("/proj", {})).resolves.toBe(false)

    fsMocks.createDirectory.mockRejectedValueOnce(new Error("no perm"))
    await expect(saveSegmentSummariesChecked("/proj", {})).resolves.toBe(false)
  })
})

describe("formatSegmentSummariesForContext", () => {
  it("空表或非对象返回空串", () => {
    expect(formatSegmentSummariesForContext(undefined)).toBe("")
    expect(formatSegmentSummariesForContext(null)).toBe("")
    expect(formatSegmentSummariesForContext({})).toBe("")
    expect(formatSegmentSummariesForContext({ "0": "   " })).toBe("")
  })

  it("按 beforeChapter 过滤数字段与章节结算，阻断未来章/未来卷/未映射别名泄漏并去重", () => {
    const store: SegmentSummaries = {
      "0": "第1-10章：初入宗门。",
      "1": "第11-20章：秘境试炼。",
      "chapter:3": "第1卷小结：宗门大比夺魁。",
      "arc:大比": "第1卷小结：宗门大比夺魁。",
      "v1:大比": "第1卷小结：宗门大比夺魁。",
      "volume:1": "第1卷总评：根基已成。",
      "v1": "第1卷总评：根基已成。",
      "arc_review:3": "弧审视：节奏紧凑，伏笔留存。",
      "arc_review:v1": "弧审视：节奏紧凑，伏笔留存。",
      "chapter:12": "未来第12章剧透。",
      "arc:未来弧": "未来第12章剧透。",
      "volume:2": "未来第2卷剧透：魔王降临。",
      "v2": "未来第2卷剧透：魔王降临。",
      "arc:v2": "未来第2卷弧结剧透。",
      "arc_review:v2": "未来第2卷弧审视剧透。",
      "v2:终战": "未来第2卷终战剧透。",
      "arc:终战": "未来第2卷终战剧透。",
    }

    const ch1Text = formatSegmentSummariesForContext(store, { beforeChapter: 1 })
    expect(ch1Text).toBe("")

    // 未提供卷映射时对未映射卷/弧键 fail-closed，不泄漏第 2 卷或未证明属于前 3 章的卷总评
    const failClosedCh4 = formatSegmentSummariesForContext(store, { beforeChapter: 4 })
    expect(failClosedCh4).toContain("[第1-10章段摘要] 第1-10章：初入宗门。")
    expect(failClosedCh4).toContain("[第3章阶段小结] 第1卷小结：宗门大比夺魁。")
    expect(failClosedCh4).toContain("[第3章弧审视] 弧审视：节奏紧凑，伏笔留存。")
    expect(failClosedCh4).not.toContain("第1卷总评：根基已成。")
    expect(failClosedCh4).not.toContain("魔王降临")
    expect(failClosedCh4).not.toContain("未来第2卷")
    expect(failClosedCh4).not.toContain("未来第12章剧透")

    // 传入明确卷/弧边界映射后，允许 < beforeChapter 的第 1 卷总结，继续严格拦截第 2 卷
    const ch4Text = formatSegmentSummariesForContext(store, {
      beforeChapter: 4,
      beforeVolume: 2,
      volumeEndChapters: { 1: 3, 2: 6 },
      arcEndChapters: { "大比": 3, "终战": 6 },
    })
    expect(ch4Text).toContain("[第1-10章段摘要] 第1-10章：初入宗门。")
    expect(ch4Text).toContain("[第3章阶段小结] 第1卷小结：宗门大比夺魁。")
    expect(ch4Text).toContain("[第3章弧审视] 弧审视：节奏紧凑，伏笔留存。")
    expect(ch4Text).toContain("第1卷总评：根基已成。")
    expect(ch4Text).not.toContain("第11-20章")
    expect(ch4Text).not.toContain("未来第12章剧透")
    expect(ch4Text).not.toContain("魔王降临")
    expect(ch4Text).not.toContain("未来第2卷")
    expect(ch4Text.match(/第1卷小结：宗门大比夺魁。/g)).toHaveLength(1)
    expect(ch4Text.match(/第1卷总评：根基已成。/g)).toHaveLength(1)

    const ch12Text = formatSegmentSummariesForContext(store, {
      beforeChapter: 12,
      volumeEndChapters: { 1: 3, 2: 6 },
    })
    expect(ch12Text).toContain("[第11-20章段摘要] 第11-20章：秘境试炼。")
    expect(ch12Text).toContain("魔王降临")
    expect(ch12Text).not.toContain("未来第12章剧透")
  })

  it("按 maxChars 预算截断并保持确定性", () => {
    const store: SegmentSummaries = {
      "0": "甲".repeat(80),
      "1": "乙".repeat(80),
    }
    const text = formatSegmentSummariesForContext(store, { maxChars: 60 })
    expect(text.length).toBeLessThanOrEqual(60)
    expect(text.endsWith("…")).toBe(true)
  })

  it("#139.4: getLatestSegmentSummaryText 支持 chapter:<N>/arc_review:<N>/volume:<V> 键且保存 chapter 结算时自动生成滚动段键", async () => {
    expect(
      getLatestSegmentSummaryText({
        "chapter:10": "第10章结案",
        "arc_review:20": "第20章弧审视",
        "volume:1": "卷一总结",
      }),
    ).toBe("第20章弧审视")
    expect(
      getLatestSegmentSummaryText({
        "volume:1": "第一卷总结",
        "volume:2": "第二卷总结",
      }),
    ).toBe("第二卷总结")

    await saveSegmentSummariesChecked("/proj", { "chapter:10": "第十章伏笔回收" })
    const writtenRaw = String(fsMocks.writeFileAtomic.mock.calls[0]?.[1] ?? "{}")
    const written = JSON.parse(writtenRaw) as SegmentSummaries
    expect(written["chapter:10"]).toBe("第十章伏笔回收")
    expect(written["0"]).toContain("第十章伏笔回收")
  })

  it("点时序剧透防线：滚动段摘要含 >= beforeChapter 未来章时自动剔除并仅按 < beforeChapter 重叠折叠", () => {
    const store: SegmentSummaries = {
      "0": "【段0 第1-10章】首第3章：雾港线索闭合。｜尾第6章：未来第6章剧透：王都钟楼坍塌。",
      "chapter:3": "雾港线索闭合。",
      "chapter:6": "未来第6章剧透：王都钟楼坍塌。",
    }
    const ch4 = formatSegmentSummariesForContext(store, { beforeChapter: 4 })
    expect(ch4).toContain("雾港线索闭合")
    expect(ch4).not.toContain("未来第6章剧透")
    expect(ch4).not.toContain("王都钟楼坍塌")

    // 无安全前置章可重建时 fail-closed 丢弃含未来章的滚动段键
    const futureOnlyRolling: SegmentSummaries = {
      "0": "【段0 第1-10章】第6章：未来第6章剧透。",
    }
    expect(formatSegmentSummariesForContext(futureOnlyRolling, { beforeChapter: 4 })).toBe("")

    // buildSegmentSummaryInput 支持 beforeChapter 严格过滤
    expect(
      buildSegmentSummaryInput(
        [
          { chapterNumber: 3, summary: "前章" },
          { chapterNumber: 4, summary: "当章" },
          { chapterNumber: 6, summary: "未来章" },
        ],
        { beforeChapter: 4 },
      ),
    ).toBe("【段0 第1-10章】第3章：前章")
  })
})
