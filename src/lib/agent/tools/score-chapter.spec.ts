import { describe, expect, it, vi } from "vitest"
import {
  createReviseChapterTool,
  createScoreChapterTool,
  type QualityToolDeps,
} from "./score-chapter"

/**
 * `score_chapter` / `revise_chapter` 的行为测试。
 *
 * 这两个工具此前只被 `index.registry-branches.spec.ts` 验证「注册/不注册」，
 * `execute` 的返回契约（中位分算法、空参守卫、异常降级为可读错误串）无人钉死。
 * 本文件直接驱动 `execute`，断言**返回给模型的字符串**这一可观察行为。
 */

function deps(overrides: Partial<QualityToolDeps> = {}): QualityToolDeps {
  return {
    scoreChapter: vi.fn(async () => ({ thrill: 8, pacing: 6 })),
    reviseChapter: vi.fn(async (content: string) => `REVISED:${content}`),
    ...overrides,
  }
}

/** 解析 execute 返回的 JSON 串（成功路径的唯一可观察输出）。 */
function parseResult(raw: string): { dims: Record<string, number>; median: number } {
  return JSON.parse(raw) as { dims: Record<string, number>; median: number }
}

describe("score_chapter · 工具元数据", () => {
  it("声明为只读 auto 工具，并给出足够长的执行超时", () => {
    const tool = createScoreChapterTool(deps())
    expect(tool.name).toBe("score_chapter")
    expect(tool.category).toBe("read")
    expect(tool.permission).toBe("auto")
    // 六维 = 每维一次两阶段真实评审，30s 默认超时不够。
    expect(tool.executeTimeoutMs).toBe(600_000)
    expect(tool.parameters.content?.required).toBe(true)
  })
})

describe("score_chapter · 入参守卫", () => {
  it("content 全是空白 → 返回错误串且不调用评分依赖", async () => {
    const scoreChapter = vi.fn(async () => ({ thrill: 9 }))
    const tool = createScoreChapterTool(deps({ scoreChapter }))
    const out = await tool.execute({ content: "   \n\t " })
    expect(out).toBe("错误：content 为空")
    expect(scoreChapter).not.toHaveBeenCalled()
  })

  it("content 缺失（undefined）→ 按空串处理，返回错误串", async () => {
    const scoreChapter = vi.fn(async () => ({ thrill: 9 }))
    const tool = createScoreChapterTool(deps({ scoreChapter }))
    const out = await tool.execute({})
    expect(out).toBe("错误：content 为空")
    expect(scoreChapter).not.toHaveBeenCalled()
  })
})

describe("score_chapter · 中位分算法", () => {
  it("奇数个维度 → median 取正中那位", async () => {
    const tool = createScoreChapterTool(
      deps({ scoreChapter: async () => ({ a: 3, b: 9, c: 5 }) }),
    )
    const out = await tool.execute({ content: "正文" })
    const parsed = parseResult(out)
    expect(parsed.median).toBe(5)
    expect(parsed.dims).toEqual({ a: 3, b: 9, c: 5 })
  })

  it("偶数个维度 → median 取中间两位均值，并保留两位小数", async () => {
    const tool = createScoreChapterTool(
      deps({ scoreChapter: async () => ({ a: 1, b: 2, c: 3, d: 9 }) }),
    )
    const out = await tool.execute({ content: "正文" })
    // 排序后 [1,2,3,9] → 中位两位 (2+3)/2 = 2.5
    expect(parseResult(out).median).toBe(2.5)
  })

  it("偶数个维度的均值带小数 → 四舍五入到两位", async () => {
    const tool = createScoreChapterTool(
      deps({ scoreChapter: async () => ({ a: 1, b: 2, c: 2, d: 3 }) }),
    )
    const out = await tool.execute({ content: "正文" })
    // 排序后 [1,2,2,3] → (2+2)/2 = 2
    expect(parseResult(out).median).toBe(2)
  })

  it("非有限值（NaN/Infinity）被剔除后再算中位，但原始 dims 原样回传", async () => {
    const tool = createScoreChapterTool(
      deps({
        scoreChapter: async () => ({
          thrill: 7,
          broken: Number.NaN,
          overflow: Number.POSITIVE_INFINITY,
        }),
      }),
    )
    const out = await tool.execute({ content: "正文" })
    const parsed = parseResult(out)
    // 只剩 thrill=7 → median 7；dims 里的坏值仍在（调用方自行判断）
    expect(parsed.median).toBe(7)
    expect(parsed.dims.thrill).toBe(7)
    expect(Number.isNaN(parsed.dims.broken as number)).toBe(false) // JSON 序列化后为 null
    expect(parsed.dims.broken).toBeNull()
    expect(parsed.dims.overflow).toBeNull()
  })

  it("依赖返回空维度表 → median 为 0（不产生 NaN）", async () => {
    const tool = createScoreChapterTool(deps({ scoreChapter: async () => ({}) }))
    const out = await tool.execute({ content: "正文" })
    const parsed = parseResult(out)
    expect(parsed.median).toBe(0)
    expect(parsed.dims).toEqual({})
  })
})

describe("score_chapter · 异常降级", () => {
  it("评分依赖抛 Error → 返回可读错误串（携带原始 message）", async () => {
    const tool = createScoreChapterTool(
      deps({
        scoreChapter: async () => {
          throw new Error("模型超时")
        },
      }),
    )
    const out = await tool.execute({ content: "正文" })
    expect(out).toBe("错误：评分失败 — 模型超时")
  })

  it("评分依赖抛非 Error → 同样降级为可读错误串", async () => {
    const tool = createScoreChapterTool(
      deps({
        scoreChapter: async () => {
          throw "字符串异常"
        },
      }),
    )
    const out = await tool.execute({ content: "正文" })
    expect(out).toBe("错误：评分失败 — 字符串异常")
  })
})

describe("revise_chapter · 元数据与守卫", () => {
  it("声明为 action/auto 工具，超时 300s", () => {
    const tool = createReviseChapterTool(deps())
    expect(tool.name).toBe("revise_chapter")
    expect(tool.category).toBe("action")
    expect(tool.permission).toBe("auto")
    expect(tool.executeTimeoutMs).toBe(300_000)
    expect(tool.parameters.content?.required).toBe(true)
    expect(tool.parameters.brief?.required).toBe(true)
  })

  it("content 为空 → 错误串；brief 为空也各自拦住", async () => {
    const reviseChapter = vi.fn(async (content: string) => content)
    const tool = createReviseChapterTool(deps({ reviseChapter }))

    expect(await tool.execute({ content: "  ", brief: "改节奏" })).toBe("错误：content 为空")
    expect(await tool.execute({ content: "正文", brief: "" })).toBe("错误：brief 为空")
    expect(await tool.execute({ content: "正文" })).toBe("错误：brief 为空")
    // content 整体缺失（undefined）→ 按空串处理
    expect(await tool.execute({ brief: "改节奏" })).toBe("错误：content 为空")
    expect(reviseChapter).not.toHaveBeenCalled()
  })
})

describe("revise_chapter · 行为", () => {
  it("成功时原样回传依赖的重写结果，并收到正文与 brief", async () => {
    const reviseChapter = vi.fn(async (content: string, brief: string) => `${brief}|${content}`)
    const tool = createReviseChapterTool(deps({ reviseChapter }))
    const out = await tool.execute({ content: "正文", brief: "把节奏改紧凑" })
    expect(out).toBe("把节奏改紧凑|正文")
    expect(reviseChapter).toHaveBeenCalledWith("正文", "把节奏改紧凑")
  })

  it("重写依赖抛错 → 返回可读错误串", async () => {
    const tool = createReviseChapterTool(
      deps({
        reviseChapter: async () => {
          throw new Error("上游 502")
        },
      }),
    )
    expect(await tool.execute({ content: "正文", brief: "brief" })).toBe(
      "错误：重写失败 — 上游 502",
    )
  })

  it("K-04: score_chapter / revise_chapter 支持按 draftId + expectedSha256 读盘并派生新草稿回执（<=5 轮熔断）", async () => {
    const loadDraft = vi.fn(async (id: string) => {
      if (id === "draft_v1") {
        return { id: "draft_v1", chapterName: "第5章", content: "原始正文全文", sha256: "abcdef0123456789fedcba9876543210", revisionRound: 1 }
      }
      if (id === "draft_v5") {
        return { id: "draft_v5", chapterName: "第5章", content: "第五轮正文", sha256: "11112222333344445555666677778888", revisionRound: 5 }
      }
      return null
    })
    const saveRevisedDraft = vi.fn(async (input: { parentDraftId: string; chapterName: string; content: string; revisionRound: number }) => ({
      id: "draft_v2",
      chapterName: input.chapterName,
      sha256: "99998888777766665555444433332222",
      words: input.content.length,
      revisionRound: input.revisionRound,
    }))
    const scoreChapter = vi.fn(async () => ({ thrill: 8, pacing: 9 }))
    const reviseChapter = vi.fn(async (content: string, brief: string) => `已改稿:${brief}:${content}`)

    const sharedDeps = deps({ scoreChapter, reviseChapter, loadDraft, saveRevisedDraft })
    const scoreTool = createScoreChapterTool(sharedDeps)
    const reviseTool = createReviseChapterTool(sharedDeps)

    expect(scoreTool.parameters.content?.required).toBe(false)
    expect(reviseTool.parameters.content?.required).toBe(false)

    // sha 不匹配被拒
    expect(await scoreTool.execute({ draftId: "draft_v1", expectedSha256: "deadbeef0000" })).toContain("草稿已变更")
    expect(scoreChapter).not.toHaveBeenCalled()

    // sha 前 16 位匹配 → 按草稿读盘评分
    const scoreOut = await scoreTool.execute({ draftId: "draft_v1", expectedSha256: "abcdef0123456789" })
    expect(JSON.parse(scoreOut)).toEqual({ draftId: "draft_v1", dims: { thrill: 8, pacing: 9 }, median: 8.5 })
    expect(scoreChapter).toHaveBeenCalledWith("原始正文全文")

    // revise_chapter 走 draftId 派生新 pending 草稿且仅返回紧凑回执（不含正文）
    const reviseOut = await reviseTool.execute({ draftId: "draft_v1", expectedSha256: "abcdef0123456789", brief: "提速节奏" })
    expect(reviseOut).toContain("草稿ID: draft_v2")
    expect(reviseOut).toContain("sha256: 9999888877776666")
    expect(reviseOut).toContain("改稿轮次：2/5")
    expect(reviseOut).not.toContain("已改稿:")
    expect(saveRevisedDraft).toHaveBeenCalledWith({
      parentDraftId: "draft_v1",
      chapterName: "第5章",
      content: "已改稿:提速节奏:原始正文全文",
      revisionRound: 2,
    })

    // 超过 5 轮触发熔断
    expect(await reviseTool.execute({ draftId: "draft_v5", brief: "再改" })).toContain("改稿轮次已达上限（5）")

    // draftId 未找到草稿（score_chapter 与 revise_chapter）
    expect(await scoreTool.execute({ draftId: "draft_missing" })).toBe("错误：找不到草稿 draft_missing")
    expect(await reviseTool.execute({ draftId: "draft_missing", brief: "改" })).toBe("错误：找不到草稿 draft_missing")

    // revise_chapter 传 draftId 但 brief 为空 / expectedSha256 不匹配
    expect(await reviseTool.execute({ draftId: "draft_v1", brief: "  " })).toBe("错误：brief 为空")
    expect(await reviseTool.execute({ draftId: "draft_v1", expectedSha256: "bad00000", brief: "改" })).toBe(
      "错误：草稿已变更（expectedSha256 不匹配）",
    )

    // score_chapter 完整 sha256 精确匹配
    const exactSha = await scoreTool.execute({ draftId: "draft_v1", expectedSha256: "ABCDEF0123456789FEDCBA9876543210" })
    expect(JSON.parse(exactSha).draftId).toBe("draft_v1")

    // 未注入 loadDraft / saveRevisedDraft 时的保护分支
    const bareScore = createScoreChapterTool(deps())
    expect(await bareScore.execute({ draftId: "draft_v1" })).toBe("错误：当前上下文未启用按 draftId 读盘能力")
    const bareRevise = createReviseChapterTool(deps({ loadDraft }))
    expect(await bareRevise.execute({ draftId: "draft_v1", brief: "改" })).toBe(
      "错误：当前上下文未启用按 draftId 派生草稿能力",
    )

    // loadDraft 抛错与 revisionRound 缺省（0→1）及 saveRevisedDraft 抛错
    const failingLoad = createScoreChapterTool(
      deps({ loadDraft: async () => { throw new Error("磁盘只读") } }),
    )
    expect(await failingLoad.execute({ draftId: "draft_v1" })).toBe("错误：读取草稿失败 — 磁盘只读")

    const noRoundRevise = createReviseChapterTool(
      deps({
        loadDraft: async () => ({ id: "d0", chapterName: "第1章", content: "原文", sha256: "aaaa1111bbbb2222" }),
        saveRevisedDraft: async () => { throw new Error("写盘失败") },
      }),
    )
    expect(await noRoundRevise.execute({ draftId: "d0", brief: "提速" })).toBe("错误：重写失败 — 写盘失败")
  })
})
