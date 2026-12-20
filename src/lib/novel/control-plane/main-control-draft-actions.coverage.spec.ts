// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { streamChat } from "@/lib/llm-client"
import { useWikiStore, type LlmConfig, type NovelConfig } from "@/stores/wiki-store"
import { BLIND_CONTINUATION_PROMOTED_FROM, type PendingTrainingRuleCandidate } from "../pipeline/continuation-training"
import type { AcceptDraftAndIngestResult } from "../chapter/accept-draft-with-ingest"
import type { FileNode } from "@/types/wiki"
import {
  adoptMainControlDraft,
  createMainControlAcceptSeam,
  listPendingTrainingProposalRules,
  resolveMainControlDraftTarget,
  reviewPendingTrainingProposalRules,
} from "./main-control-draft-actions"

const llmConfig: LlmConfig = {
  ...useWikiStore.getState().llmConfig,
  provider: "openai",
  apiKey: "k",
  model: "m",
}

function novelConfig(overrides: Partial<NovelConfig> = {}): NovelConfig {
  return { ...useWikiStore.getState().novelConfig, autoIngestOnSave: false, ...overrides }
}

function makePendingRule(id: string, status: "pending" | "accepted" = "pending"): PendingTrainingRuleCandidate {
  return {
    id,
    sourceChapter: 1,
    dimension: "pacing",
    pattern: "short_sentence_pacing",
    directive: "对话后补一句动作反应",
    confidence: 0.85,
    supportCount: 2,
    sourceChapters: [1, 2],
    promotedFrom: BLIND_CONTINUATION_PROMOTED_FROM,
    status: status as PendingTrainingRuleCandidate["status"],
  }
}

describe("main-control-draft-actions coverage", () => {
  it("createMainControlAcceptSeam 透传 expectedDraftContent 且 resolveMainControlDraftTarget 支持 gated", async () => {
    const acceptDraft = vi.fn(async () => ({ formalChapterPath: "/proj/wiki/chapters/第1章.md" }))
    const seamWithExpected = createMainControlAcceptSeam({
      projectPath: "/proj",
      draftId: "d1",
      confirmed: true,
      acceptDraft,
      expectedDraftContent: "snapshot-v1",
    })
    await seamWithExpected("/proj/wiki/chapters/第1章.md")
    expect(acceptDraft).toHaveBeenCalledWith({
      projectPath: "/proj",
      draftId: "d1",
      formalChapterPath: "/proj/wiki/chapters/第1章.md",
      confirmed: true,
      expectedDraftContent: "snapshot-v1",
    })

    const target = resolveMainControlDraftTarget("/proj", "第3章", "/proj/wiki/chapters/第2章.md", true)
    expect(target).toContain("/proj")
  })

  it("adoptMainControlDraft 透传可选字段与 opt-in 显式章节训练，并忽略 enabled=false", async () => {
    type RawAdoptInput = Parameters<NonNullable<NonNullable<Parameters<typeof adoptMainControlDraft>[1]>["adoptAndIngest"]>>[0]
    const adoptAndIngest = vi.fn(async (_input: RawAdoptInput): Promise<AcceptDraftAndIngestResult> => ({
      formalChapterPath: "/proj/wiki/chapters/第4章.md",
      ingest: "skipped-config",
    }))
    const resolveTarget = vi.fn(async () => "/should/not/be/called.md")
    const acceptDraft = vi.fn(async () => ({ formalChapterPath: "/proj/wiki/chapters/第4章.md" }))
    const predictor = vi.fn(async () => "续写片段")

    await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "d4",
        chapterName: "第4章",
        formalChapterPath: "/proj/wiki/chapters/第4章.md",
        expectedDraftContent: "body-v1",
        previousContent: "old-body",
        reviewFindings: [{ type: "pacing", message: "拖沓", severity: "medium" }],
        editImpactStores: { canonEdges: [], downstreamChapters: [] },
        maxReplanChapters: 3,
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        continuationTraining: {
          enabled: true,
          chapters: [
            { chapterNumber: 1, content: "第一章正文内容包含动作、对白和场景切换细节。" },
            { chapterNumber: 2, content: "第二章正文内容包含冲突推进与对话反应描写。" },
          ],
          predictor,
          chapterCap: 4,
          splitRatio: 0.5,
          minChapterChars: 10,
          minSupport: 1,
        },
      },
      { adoptAndIngest, resolveTarget, acceptDraft },
    )

    expect(resolveTarget).not.toHaveBeenCalled()
    expect(adoptAndIngest).toHaveBeenCalledWith(
      expect.objectContaining({
        formalChapterPath: "/proj/wiki/chapters/第4章.md",
        previousContent: "old-body",
        maxReplanChapters: 3,
        continuationTraining: expect.objectContaining({
          predictor,
          chapterCap: 4,
          splitRatio: 0.5,
          minChapterChars: 10,
          minSupport: 1,
        }),
      }),
    )

    adoptAndIngest.mockClear()
    await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "d4b",
        chapterName: "第4章",
        formalChapterPath: "/proj/wiki/chapters/第4章.md",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        continuationTraining: {
          enabled: false,
          chapters: [{ chapterNumber: 1, content: "正文" }],
        },
      },
      { adoptAndIngest, acceptDraft },
    )
    const callArg = adoptAndIngest.mock.calls[0]?.[0]
    expect(callArg?.continuationTraining).toBeUndefined()
  })

  it("runPostAdoptConvenienceTraining 覆盖 aborted、run 空/过滤/异常，以及 chapters+run 走便利路径", async () => {
    const baseOutcome: AcceptDraftAndIngestResult = {
      formalChapterPath: "",
      ingest: "skipped-config",
    }
    const adoptAndIngest = vi.fn(async () => baseOutcome)
    const stagePendingTrainingRules = vi.fn(async () => 0)

    const aborted = new AbortController()
    aborted.abort()
    const runSpy = vi.fn(async () => [makePendingRule("r1")])
    await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "d1",
        chapterName: "第2章",
        formalChapterPath: "/proj/wiki/chapters/第2章.md",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        signal: aborted.signal,
        continuationTraining: { enabled: true, run: runSpy },
      },
      { adoptAndIngest, stagePendingTrainingRules },
    )
    expect(runSpy).not.toHaveBeenCalled()

    const outUndefined = await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "d2",
        chapterName: "第2章",
        formalChapterPath: "/proj/wiki/chapters/第2章.md",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        continuationTraining: { enabled: true, run: async () => undefined },
      },
      { adoptAndIngest, stagePendingTrainingRules },
    )
    expect(outUndefined.continuationTrainingRules).toBeUndefined()

    const outNonPending = await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "d3",
        chapterName: "第2章",
        formalChapterPath: "/proj/wiki/chapters/第2章.md",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        continuationTraining: { enabled: true, run: async () => [makePendingRule("r-acc", "accepted")] },
      },
      { adoptAndIngest, stagePendingTrainingRules },
    )
    expect(outNonPending.continuationTrainingRules).toBeUndefined()
    expect(stagePendingTrainingRules).not.toHaveBeenCalled()

    const outMixed = await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "d4",
        chapterName: "第2章",
        formalChapterPath: "/proj/wiki/chapters/第2章.md",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        continuationTraining: {
          enabled: true,
          chapters: [{ chapterNumber: 1, content: "正文" }],
          run: async () => [makePendingRule("r-pend", "pending"), makePendingRule("r-acc", "accepted")],
        },
      },
      { adoptAndIngest, stagePendingTrainingRules },
    )
    expect(outMixed.continuationTrainingRules).toHaveLength(1)
    expect(outMixed.continuationTrainingRules?.[0]?.id).toBe("r-pend")
    expect(stagePendingTrainingRules).toHaveBeenCalledWith(
      "/proj",
      [expect.objectContaining({ id: "r-pend" })],
      { formalChapterPath: "/proj/wiki/chapters/第2章.md", chapterNumber: 2 },
    )

    const outThrows = await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "d5",
        chapterName: "第2章",
        formalChapterPath: "/proj/wiki/chapters/第2章.md",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        continuationTraining: {
          enabled: true,
          run: async () => {
            throw new Error("boom")
          },
        },
      },
      { adoptAndIngest, stagePendingTrainingRules },
    )
    expect(outThrows).toEqual(baseOutcome)
  })

  it("loadLatestAcceptedFormalChapters 与 createLlmContinuationPredictor 覆盖 QM 回退、过滤及 streamError", async () => {
    const adoptAndIngest = vi.fn(async () => ({
      formalChapterPath: "/proj/QM/chapters/ch2.md",
      ingest: "skipped-config" as const,
    }))
    const stagePendingTrainingRules = vi.fn(async () => 0)

    const qmNodes: FileNode[] = Array.from({ length: 26 }, (_, idx) => {
      const n = idx + 1
      return { name: `ch-${String(n).padStart(2, "0")}.md`, path: `/proj/QM/chapters/ch-${n}.md`, is_dir: false }
    })
    qmNodes.push(
      { name: "outline.md", path: "/proj/QM/chapters/outline.md", is_dir: false },
      { name: "bad-num.md", path: "/proj/QM/chapters/bad-num.md", is_dir: false },
      { name: "short.md", path: "/proj/QM/chapters/short.md", is_dir: false },
      { name: "read-err.md", path: "/proj/QM/chapters/read-err.md", is_dir: false },
    )

    const listDirectory = vi.fn(async (dirPath: string): Promise<FileNode[]> => {
      if (dirPath.endsWith("/wiki/chapters")) throw new Error("missing wiki chapters")
      return qmNodes
    })

    const readFile = vi.fn(async (filePath: string): Promise<string> => {
      if (filePath.endsWith("outline.md")) return "---\ntype: outline\n---\n大纲"
      if (filePath.endsWith("bad-num.md")) return "---\ntype: chapter\nchapter_status: final\nchapter_number: 0\n---\n正文足够长但章号无效。"
      if (filePath.endsWith("short.md")) return "---\ntype: chapter\nchapter_status: final\nchapter_number: 99\n---\n短"
      if (filePath.endsWith("read-err.md")) throw new Error("io error")
      return "\uFEFF---\ntype: chapter\nchapter_status: final\nchapter_number: 25\n---\n" + "林尘推开木门，他说道：“必须马上动身。”脚步在青石板上回响，众人沉默不语。"
    })

    const listDupNodes = vi.fn(async (dirPath: string): Promise<FileNode[]> => {
      if (dirPath.endsWith("/wiki/chapters")) {
        return [{ name: "chapter-1.md", path: "/proj/wiki/chapters/chapter-1.md", is_dir: false }]
      }
      return [
        { name: "chapter-1.md", path: "/proj/QM/chapters/chapter-1.md", is_dir: false },
        { name: "chapter-2.md", path: "/proj/QM/chapters/chapter-2.md", is_dir: false },
      ]
    })

    const streamErrorChat: typeof streamChat = async (_cfg, _msgs, cb) => {
      cb.onToken("tok")
      cb.onError(new Error("llm stream error"))
    }

    const outStreamErr = await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "d-stream-err",
        chapterName: "第2章",
        formalChapterPath: "/proj/QM/chapters/chapter-2.md",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        continuationTraining: { enabled: true, chapterCap: 2, minChapterChars: 12 },
      },
      {
        adoptAndIngest,
        listDirectory: listDupNodes,
        readFile: async (p) =>
          p.includes("chapter-1")
            ? "---\ntype: chapter\nchapter_status: final\nchapter_number: 1\n---\n第一章较长正式内容：林尘说道：“准备出发。”脚步声响起。\n\n众人跟上。"
            : "\uFEFF---\ntype: chapter\nchapter_status: final\nchapter_number: 2\n---\n第二章较长正式内容：林尘压低声音道：“小心前方机关。”",
        streamChat: streamErrorChat,
        stagePendingTrainingRules,
      },
    )
    expect(outStreamErr.continuationTrainingRules).toBeUndefined()
    expect(stagePendingTrainingRules).not.toHaveBeenCalled()

    await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "d-many",
        chapterName: "第26章",
        formalChapterPath: "/proj/QM/chapters/ch-26.md",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        continuationTraining: {
          enabled: true,
          predictor: async () => "",
          chapterCap: 3,
          splitRatio: 0.5,
          minChapterChars: 12,
          minSupport: 5,
        },
      },
      { adoptAndIngest, listDirectory, readFile, stagePendingTrainingRules },
    )
    expect(listDirectory).toHaveBeenCalledTimes(2)
    expect(stagePendingTrainingRules).not.toHaveBeenCalled()

    const abortDuringRead = new AbortController()
    await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "d-abort-after-load",
        chapterName: "第2章",
        formalChapterPath: "/proj/QM/chapters/chapter-2.md",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        signal: abortDuringRead.signal,
        continuationTraining: {
          enabled: true,
          predictor: async () => "正文",
          minChapterChars: 10,
        },
      },
      {
        adoptAndIngest,
        listDirectory: async (dir) => {
          abortDuringRead.abort()
          return listDupNodes(dir)
        },
        readFile: async (p) =>
          p.includes("chapter-1")
            ? "---\ntype: chapter\nchapter_status: final\nchapter_number: 1\n---\n足够长的一段正文内容细节。"
            : "---\ntype: chapter\nchapter_status: final\nchapter_number: 2\n---\n第二段足够长正文内容细节。",
        stagePendingTrainingRules,
      },
    )
    expect(stagePendingTrainingRules).not.toHaveBeenCalled()
  })

  it("listPendingTrainingProposalRules 覆盖路径校验、缺失/损坏/reviewed/pending 状态", async () => {
    await expect(listPendingTrainingProposalRules("")).rejects.toThrow("projectPath 不能为空")
    await expect(listPendingTrainingProposalRules("/bad\0path")).rejects.toThrow("projectPath 不能为空")

    const missing = await listPendingTrainingProposalRules("/proj/", {
      fileExists: async () => false,
    })
    expect(missing).toEqual({
      proposalPath: "/proj/.novel/post-accept-proposals.json",
      status: "empty",
      pendingRules: [],
      totalRules: 0,
    })

    const readErr = await listPendingTrainingProposalRules("/proj", {
      fileExists: async () => {
        throw new Error("stat fail")
      },
    })
    expect(readErr.status).toBe("empty")

    const readFileThrow = await listPendingTrainingProposalRules("/proj", {
      fileExists: async () => true,
      readFile: async () => {
        throw new Error("read fail")
      },
    })
    expect(readFileThrow.status).toBe("empty")

    const badJson = await listPendingTrainingProposalRules("/proj", {
      fileExists: async () => true,
      readFile: async () => "{not-json",
    })
    expect(badJson.status).toBe("empty")

    const badShape = await listPendingTrainingProposalRules("/proj", {
      fileExists: async () => true,
      readFile: async () => JSON.stringify({ entries: "not-array" }),
    })
    expect(badShape.status).toBe("empty")

    const reviewed = await listPendingTrainingProposalRules("/proj", {
      fileExists: async () => true,
      readFile: async () =>
        "\uFEFF" +
        JSON.stringify({
          entries: [
            null,
            { continuationTrainingRules: "bad" },
            {
              continuationTrainingRules: [
                null,
                { id: "" },
                makePendingRule("r-acc", "accepted"),
              ],
            },
          ],
        }),
    })
    expect(reviewed.status).toBe("reviewed")
    expect(reviewed.totalRules).toBe(1)
    expect(reviewed.pendingRules).toEqual([])

    const pending = await listPendingTrainingProposalRules("/proj", {
      fileExists: async () => true,
      readFile: async () =>
        JSON.stringify({
          entries: [
            {
              continuationTrainingRules: [
                makePendingRule("r-pend", "pending"),
                makePendingRule("r-acc", "accepted"),
              ],
            },
          ],
        }),
    })
    expect(pending.status).toBe("pending_review")
    expect(pending.totalRules).toBe(2)
    expect(pending.pendingRules.map((r) => r.id)).toEqual(["r-pend"])
  })

  it("reviewPendingTrainingProposalRules 覆盖确认、参数校验、去重与委托调用", async () => {
    await expect(
      reviewPendingTrainingProposalRules({ projectPath: "/proj", confirmed: false, acceptIds: ["r1"] }),
    ).rejects.toThrow("先经作者显式确认")

    await expect(
      reviewPendingTrainingProposalRules({ projectPath: "  ", confirmed: true, acceptIds: ["r1"] }),
    ).rejects.toThrow("projectPath 不能为空")

    await expect(
      reviewPendingTrainingProposalRules({
        projectPath: "/proj",
        confirmed: true,
        acceptIds: ["r1"],
        rejectionReason: "bad\0reason",
      }),
    ).rejects.toThrow("rejectionReason 格式非法")

    await expect(
      reviewPendingTrainingProposalRules({
        projectPath: "/proj",
        confirmed: true,
        acceptIds: "r1" as unknown as string[],
      }),
    ).rejects.toThrow("必须是字符串数组")

    await expect(
      reviewPendingTrainingProposalRules({
        projectPath: "/proj",
        confirmed: true,
        acceptIds: ["r1", ""],
      }),
    ).rejects.toThrow("包含非法规则 ID")

    await expect(
      reviewPendingTrainingProposalRules({
        projectPath: "/proj",
        confirmed: true,
      }),
    ).rejects.toThrow("不能同时为空")

    await expect(
      reviewPendingTrainingProposalRules({
        projectPath: "/proj",
        confirmed: true,
        acceptIds: ["r1"],
        rejectIds: [" r1 "],
      }),
    ).rejects.toThrow("不能同时出现在采纳与拒绝列表中")

    const reviewTrainingRules = vi.fn(async () => ({
      acceptedRules: [
        {
          ...makePendingRule("r1", "accepted"),
          status: "accepted" as const,
          layer: "learned_training" as const,
          gate: "quality" as const,
          dimensionId: "slop_explanation" as const,
        },
      ],
      rejectedIds: ["r2"],
      pendingCount: 0,
      rulePack: { id: "learned-pack", rules: [] },
    }))
    const res = await reviewPendingTrainingProposalRules(
      {
        projectPath: " /proj ",
        confirmed: true,
        acceptIds: ["r1", " r1 "],
        rejectIds: ["r2"],
        rejectionReason: "暂不采纳",
      },
      { reviewTrainingRules },
    )
    expect(reviewTrainingRules).toHaveBeenCalledWith("/proj", {
      acceptIds: ["r1"],
      rejectIds: ["r2"],
      rejectionReason: "暂不采纳",
    })
    expect(res.acceptedRules).toHaveLength(1)

    reviewTrainingRules.mockClear()
    await reviewPendingTrainingProposalRules(
      {
        projectPath: "/proj",
        confirmed: true,
        acceptIds: ["r3"],
      },
      { reviewTrainingRules },
    )
    expect(reviewTrainingRules).toHaveBeenCalledWith("/proj", {
      acceptIds: ["r3"],
      rejectIds: [],
    })
  })

  it("覆盖无编号章节、非 enabled 便利训练、title/空目录分支与 predictor 中途取消", async () => {
    const adoptAndIngest = vi.fn(async (): Promise<AcceptDraftAndIngestResult> => ({
      formalChapterPath: "/proj/wiki/chapters/番外.md",
      ingest: "skipped-config",
    }))
    const stagePendingTrainingRules = vi.fn(async () => 0)
    const acceptDraft = vi.fn(async () => ({ formalChapterPath: "/proj/wiki/chapters/番外.md" }))

    await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "d-ex-min",
        chapterName: "番外",
        formalChapterPath: "/proj/wiki/chapters/番外.md",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        continuationTraining: {
          enabled: true,
          chapters: [{ chapterNumber: 1, content: "正文" }],
        },
      },
      { adoptAndIngest, acceptDraft },
    )

    const ac = new AbortController()
    let streamCalls = 0
    const abortOnSecondStream: typeof streamChat = async (_cfg, _msgs, cb) => {
      streamCalls += 1
      cb.onToken("足够长的续写文本输出内容。")
      if (streamCalls === 1) {
        ac.abort()
      }
      cb.onDone()
    }
    const chFiles = async (dirPath: string): Promise<FileNode[]> => {
      if (dirPath.endsWith("/wiki/chapters")) return []
      return [
        { name: "chapter-01.md", path: "/proj/QM/chapters/chapter-01.md", is_dir: false },
        { name: "chapter-02.md", path: "/proj/QM/chapters/chapter-02.md", is_dir: false },
      ]
    }
    const chRead = async (p: string): Promise<string> =>
      `---\ntype: chapter\nchapter_status: final\ntitle: ${p.endsWith("01.md") ? "风起" : "云涌"}\n---\n` +
      "林尘站在石阶上说道：“风声紧了。”随风拂过衣袖，他转身离去，脚步沉稳而迅速。"

    await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "d-abort-mid",
        chapterName: "序章",
        formalChapterPath: "/proj/wiki/chapters/序章.md",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        signal: ac.signal,
        continuationTraining: {
          enabled: true,
          predictor: undefined,
          run: async () => [makePendingRule("r-extra", "pending")],
        },
      },
      { adoptAndIngest },
    )

    await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "d-predictor-direct",
        chapterName: "序章",
        formalChapterPath: "/proj/wiki/chapters/序章.md",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        signal: ac.signal,
        continuationTraining: {
          enabled: true,
          splitRatio: 0.5,
          minSupport: 1,
          minChapterChars: 12,
        },
      },
      { adoptAndIngest, listDirectory: chFiles, readFile: chRead, streamChat: abortOnSecondStream, stagePendingTrainingRules },
    )
    expect(streamCalls).toBe(1)

    const noTitleRead = async (p: string): Promise<string> =>
      `---\ntype: chapter\nchapter_status: final\nchapter_number: ${p.endsWith("01.md") ? 1 : 2}\n---\n` +
      "林尘说道：“继续前行。”众人点头跟上，走廊尽头亮起微弱灯光，照亮前方。"

    await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "d-no-title",
        chapterName: "序章",
        formalChapterPath: "/proj/wiki/chapters/序章.md",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        continuationTraining: {
          enabled: true,
          predictor: async () => "短",
          splitRatio: 0.5,
          minSupport: 5,
          minChapterChars: 12,
        },
      },
      { adoptAndIngest, listDirectory: chFiles, readFile: noTitleRead, stagePendingTrainingRules },
    )

    const emptyEntries = await listPendingTrainingProposalRules("/proj", {
      fileExists: async () => true,
      readFile: async () => JSON.stringify({ entries: [] }),
    })
    expect(emptyEntries.status).toBe("empty")

    const defaultDepsSnap = await listPendingTrainingProposalRules("/proj")
    expect(defaultDepsSnap.status).toBe("empty")
  })
})
