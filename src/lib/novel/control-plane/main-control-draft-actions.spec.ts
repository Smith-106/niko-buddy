// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * main-control-draft-actions.spec — F3 ① ②：主控采纳路径的 accept seam 就是
 * `acceptChapterDraft`（与 ChapterDraftDock 同一实现），且未确认时不写正式正文。
 *
 * 断言策略：
 * - 生产默认（不注入 deps）必须命中 `draft-manager.acceptChapterDraft` 的 mock →
 *   证明 seam 不是「另一份采纳逻辑」，而是同一实现的适配器；
 * - `confirmed` 原样透传，不在 seam 里硬编码 true → 未确认时由 draft-manager 抛错，
 *   写盘 deps 一次都不被调用。
 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig, NovelConfig } from "@/stores/wiki-store"
import { useWikiStore } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import { BLIND_CONTINUATION_PROMOTED_FROM, type PendingTrainingRuleCandidate } from "../pipeline/continuation-training"

const acceptChapterDraft = vi.fn()

vi.mock("../chapter/draft-manager", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chapter/draft-manager")>()
  return { ...actual, acceptChapterDraft, acceptChapterDraftWithLifecycle: acceptChapterDraft }
})

const actualDraftManager = await vi.importActual<typeof import("../chapter/draft-manager")>("../chapter/draft-manager")
const {
  adoptMainControlDraft,
  createMainControlAcceptSeam,
  listPendingTrainingProposalRules,
  resolveMainControlDraftTarget,
  reviewPendingTrainingProposalRules,
} = await import("./main-control-draft-actions")

const llmConfig = { provider: "openai", apiKey: "k", model: "m", baseUrl: "" } as unknown as LlmConfig

function novelConfig(overrides: Partial<NovelConfig> = {}): NovelConfig {
  return { ...useWikiStore.getState().novelConfig, autoIngestOnSave: false, ...overrides }
}

beforeEach(() => {
  acceptChapterDraft.mockReset()
  acceptChapterDraft.mockResolvedValue({ formalChapterPath: "/proj/wiki/chapters/第3章.md" })
})

describe("createMainControlAcceptSeam", () => {
  it("生产默认转调 acceptChapterDraft（与 ChapterDraftDock 同一实现），并原样透传 confirmed", async () => {
    const seam = createMainControlAcceptSeam({
      projectPath: "/proj",
      draftId: "draft_1_abc",
      confirmed: true,
    })
    await seam("/proj/wiki/chapters/第3章.md")

    expect(acceptChapterDraft).toHaveBeenCalledTimes(1)
    expect(acceptChapterDraft).toHaveBeenCalledWith({
      projectPath: "/proj",
      draftId: "draft_1_abc",
      formalChapterPath: "/proj/wiki/chapters/第3章.md",
      confirmed: true,
    })
  })

  it("confirmed=false 原样透传（seam 不得把确认压成自证）", async () => {
    const seam = createMainControlAcceptSeam({
      projectPath: "/proj",
      draftId: "draft_1_abc",
      confirmed: false,
    })
    await seam("/proj/wiki/chapters/第3章.md")

    expect(acceptChapterDraft).toHaveBeenCalledWith(
      expect.objectContaining({ confirmed: false, draftId: "draft_1_abc" }),
    )
  })
})

describe("resolveMainControlDraftTarget", () => {
  it("同名同书复用选中文件，否则落 wiki/chapters（与 ChapterDraftDock 同一解析）", () => {
    expect(resolveMainControlDraftTarget("/proj", "第3章")).toBe("/proj/wiki/chapters/第3章.md")
    expect(resolveMainControlDraftTarget("/proj", "第3章", "/proj/wiki/chapters/第3章.md")).toBe(
      "/proj/wiki/chapters/第3章.md",
    )
    expect(resolveMainControlDraftTarget("/proj", "第3章", "/proj/wiki/chapters/第9章.md")).toBe(
      "/proj/wiki/chapters/第3章.md",
    )
    // R2-W01 BLOCKING-7：同步签名保留，支持 gated=true 规范路径解析
    expect(resolveMainControlDraftTarget("/proj", "第3章", null, true)).toBe("/proj/wiki/chapters/chapter-003.md")
    expect(resolveMainControlDraftTarget("/proj", "第3章", "/proj/QM/chapters/chapter-003.md", true)).toBe(
      "/proj/QM/chapters/chapter-003.md",
    )
  })
})

describe("adoptMainControlDraft", () => {
  it("确认后走 accept → 记忆回填降级分类（autoIngestOnSave 关闭 ⇒ skipped-config）", async () => {
    const out = await adoptMainControlDraft({
      projectPath: "/proj",
      draftId: "draft_1_abc",
      chapterName: "第3章",
      confirmed: true,
      novelConfig: novelConfig(),
      llmConfig,
    })

    expect(acceptChapterDraft).toHaveBeenCalledTimes(1)
    expect(acceptChapterDraft).toHaveBeenCalledWith(
      expect.objectContaining({ draftId: "draft_1_abc", formalChapterPath: "/proj/wiki/chapters/第3章.md", confirmed: true }),
    )
    expect(out).toEqual({ formalChapterPath: "/proj/wiki/chapters/第3章.md", ingest: "skipped-config" })
  })

  it("未确认时不写正式正文：真实 acceptChapterDraft 抛错，writeFileAtomic 零调用", async () => {
    const writeFileAtomic = vi.fn(async () => {})
    const writeFile = vi.fn(async () => {})
    const readFile = vi.fn(async () => "")
    const listDirectory = vi.fn(async () => [])
    const fileExists = vi.fn(async () => true)
    const createDirectory = vi.fn(async () => {})

    // 注入真实 draft-manager 实现（只换 IO deps）：确认判定仍在 draft-manager 内。
    const acceptDraftWithFakeFs: typeof actualDraftManager.acceptChapterDraft = (input) =>
      actualDraftManager.acceptChapterDraft(input, {
        fileExists,
        createDirectory,
        writeFile,
        writeFileAtomic,
        readFile,
        listDirectory,
      })

    await expect(
      adoptMainControlDraft(
        {
          projectPath: "/proj",
          draftId: "draft_1_abc",
          chapterName: "第3章",
          confirmed: false,
          novelConfig: novelConfig(),
          llmConfig,
        },
        { acceptDraft: acceptDraftWithFakeFs },
      ),
    ).rejects.toThrow("采纳草稿必须先确认")

    expect(writeFileAtomic).not.toHaveBeenCalled()
    expect(writeFile).not.toHaveBeenCalled()
  })

  it("R2-W01：未显式传 formalChapterPath 的 gated 草稿异步经 resolveChapterDraftAdoptionTarget 解析落点", async () => {
    const resolveTarget = vi.fn(async () => "/proj/QM/chapters/chapter-003.md")
    acceptChapterDraft.mockResolvedValue({ formalChapterPath: "/proj/QM/chapters/chapter-003.md" })

    const out = await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "draft_gated_1",
        chapterName: "第3章",
        confirmed: true,
        adoptionGate: { status: "passed", bodySha256: "a".repeat(64) },
        novelConfig: novelConfig(),
        llmConfig,
      },
      { resolveTarget },
    )

    expect(resolveTarget).toHaveBeenCalledWith(
      "/proj",
      { chapterName: "第3章", adoptionGate: { status: "passed", bodySha256: "a".repeat(64) } },
      null,
    )
    expect(acceptChapterDraft).toHaveBeenCalledWith(
      expect.objectContaining({ formalChapterPath: "/proj/QM/chapters/chapter-003.md", confirmed: true }),
    )
    expect(out.formalChapterPath).toBe("/proj/QM/chapters/chapter-003.md")
  })

  it("向 acceptDraftAndIngest 透传 draftId、chapterName 与解析后的 chapterNumber", async () => {
    const adoptAndIngest = vi.fn(async () => ({
      formalChapterPath: "/proj/wiki/chapters/第3章.md",
      ingest: "skipped-config" as const,
    }))
    await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "draft_forward_3",
        chapterName: "第3章",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
      },
      { adoptAndIngest },
    )

    expect(adoptAndIngest).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: "/proj",
        formalChapterPath: "/proj/wiki/chapters/第3章.md",
        draftId: "draft_forward_3",
        chapterName: "第3章",
        chapterNumber: 3,
      }),
    )
  })

  it("SPEC-A1: 透传 previousContent / reviewFindings / editImpactStores / maxReplanChapters 至 acceptDraftAndIngest", async () => {
    const adoptAndIngest = vi.fn(async () => ({
      formalChapterPath: "/proj/wiki/chapters/第3章.md",
      ingest: "skipped-config" as const,
    }))
    const findings = [{ severity: "warning", type: "anti_ai", message: "去除模板腔" }]
    const stores = { characters: [{ id: "c1", characterName: "林渊" }] }
    await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "draft_forward_analysis",
        chapterName: "第3章",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        previousContent: "旧稿正文",
        reviewFindings: findings,
        editImpactStores: stores,
        maxReplanChapters: 3,
      },
      { adoptAndIngest },
    )

    expect(adoptAndIngest).toHaveBeenCalledWith(
      expect.objectContaining({
        previousContent: "旧稿正文",
        reviewFindings: findings,
        editImpactStores: stores,
        maxReplanChapters: 3,
      }),
    )
  })

  it("R3: 透传 continuationTraining 至 acceptDraftAndIngest，且未确认时不触发训练或写盘", async () => {
    const adoptAndIngest = vi.fn(async () => ({
      formalChapterPath: "/proj/wiki/chapters/第3章.md",
      ingest: "skipped-config" as const,
    }))
    const continuationTraining = {
      chapters: [
        {
          chapterNumber: 1,
          content: "冷雨顺着瓦檐滴落。林渊蹲在墙根下。「走吧，」顾言低声催促。",
        },
      ],
      predictor: vi.fn(async () => "显然这一切早已注定。"),
    }

    await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "draft_ct_1",
        chapterName: "第3章",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        continuationTraining,
      },
      { adoptAndIngest },
    )
    expect(adoptAndIngest).toHaveBeenCalledWith(
      expect.objectContaining({ continuationTraining }),
    )

    // 未确认时走真实 acceptDraftAndIngest + 假 FS acceptChapterDraft：accept 直接抛错，predictor 零调用
    const acceptDraftReject: typeof actualDraftManager.acceptChapterDraft = (input) =>
      actualDraftManager.acceptChapterDraft(input, {
        fileExists: vi.fn(async () => true),
        createDirectory: vi.fn(async () => {}),
        writeFile: vi.fn(async () => {}),
        writeFileAtomic: vi.fn(async () => {}),
        readFile: vi.fn(async () => ""),
        listDirectory: vi.fn(async () => []),
      })

    await expect(
      adoptMainControlDraft(
        {
          projectPath: "/proj",
          draftId: "draft_ct_2",
          chapterName: "第3章",
          confirmed: false,
          novelConfig: novelConfig(),
          llmConfig,
          continuationTraining,
        },
        { acceptDraft: acceptDraftReject },
      ),
    ).rejects.toThrow("采纳草稿必须先确认")
    expect(continuationTraining.predictor).not.toHaveBeenCalled()
  })
})

describe("reviewPendingTrainingProposalRules", () => {
  it("严格校验 projectPath、confirmed 与 accept/reject 裁决合法性", async () => {
    const reviewSpy = vi.fn()
    await expect(
      reviewPendingTrainingProposalRules({ projectPath: "   ", confirmed: true, acceptIds: ["r1"] }, { reviewTrainingRules: reviewSpy }),
    ).rejects.toThrow("projectPath 不能为空")
    await expect(
      reviewPendingTrainingProposalRules({ projectPath: "/proj\0bad", confirmed: true, acceptIds: ["r1"] }, { reviewTrainingRules: reviewSpy }),
    ).rejects.toThrow("projectPath 不能为空")
    await expect(
      reviewPendingTrainingProposalRules(
        { projectPath: "/proj", confirmed: false, acceptIds: ["r1"] },
        { reviewTrainingRules: reviewSpy },
      ),
    ).rejects.toThrow("必须先经作者显式确认")
    await expect(
      reviewPendingTrainingProposalRules(
        { projectPath: "/proj", confirmed: undefined as unknown as boolean, acceptIds: ["r1"] },
        { reviewTrainingRules: reviewSpy },
      ),
    ).rejects.toThrow("必须先经作者显式确认")
    await expect(
      reviewPendingTrainingProposalRules({ projectPath: "/proj", confirmed: true }, { reviewTrainingRules: reviewSpy }),
    ).rejects.toThrow("不能同时为空")
    await expect(
      reviewPendingTrainingProposalRules(
        { projectPath: "/proj", confirmed: true, acceptIds: ["  "] },
        { reviewTrainingRules: reviewSpy },
      ),
    ).rejects.toThrow("非法规则 ID")
    await expect(
      reviewPendingTrainingProposalRules(
        { projectPath: "/proj", confirmed: true, acceptIds: ["r1"], rejectIds: ["r1"] },
        { reviewTrainingRules: reviewSpy },
      ),
    ).rejects.toThrow("不能同时出现在采纳与拒绝列表中")
    await expect(
      reviewPendingTrainingProposalRules(
        { projectPath: "/proj", confirmed: true, rejectIds: ["r2"], rejectionReason: "bad\0reason" },
        { reviewTrainingRules: reviewSpy },
      ),
    ).rejects.toThrow("rejectionReason 格式非法")
    expect(reviewSpy).not.toHaveBeenCalled()
  })

  it("清洗去重后转调 reviewTrainingRulesInProposals 并返回结果", async () => {
    const fakeResult = {
      acceptedRules: [],
      rejectedIds: ["lt-2"],
      pendingCount: 0,
      rulePack: { id: "pack.learned-training", rules: [] },
    }
    const reviewSpy = vi.fn(async () => fakeResult)
    const out = await reviewPendingTrainingProposalRules(
      {
        projectPath: " /proj ",
        confirmed: true,
        acceptIds: [" lt-1 ", "lt-1"],
        rejectIds: ["lt-2"],
        rejectionReason: "暂不适用本章",
      },
      { reviewTrainingRules: reviewSpy },
    )

    expect(reviewSpy).toHaveBeenCalledWith("/proj", {
      acceptIds: ["lt-1"],
      rejectIds: ["lt-2"],
      rejectionReason: "暂不适用本章",
    })
    expect(out).toBe(fakeResult)
  })
})

describe("listPendingTrainingProposalRules", () => {
  it("校验 projectPath 并安全处理文件缺失或损坏 JSON（绝不写盘）", async () => {
    await expect(listPendingTrainingProposalRules("")).rejects.toThrow("projectPath 不能为空")
    await expect(listPendingTrainingProposalRules("/proj\0bad")).rejects.toThrow("projectPath 不能为空")

    const missing = await listPendingTrainingProposalRules("/proj", {
      fileExists: vi.fn(async () => false),
      readFile: vi.fn(),
    })
    expect(missing).toEqual({
      proposalPath: "/proj/.novel/post-accept-proposals.json",
      status: "empty",
      pendingRules: [],
      totalRules: 0,
    })

    const corrupt = await listPendingTrainingProposalRules("/proj/", {
      fileExists: vi.fn(async () => true),
      readFile: vi.fn(async () => "{bad-json"),
    })
    expect(corrupt).toEqual({
      proposalPath: "/proj/.novel/post-accept-proposals.json",
      status: "empty",
      pendingRules: [],
      totalRules: 0,
    })
  })

  it("仅筛选 status=pending 规则并统计 totalRules（排除 accepted/rejected）", async () => {
    const readFile = vi.fn(async () =>
      JSON.stringify({
        schemaVersion: "post-accept-proposals/1.0",
        entries: [
          {
            id: "prop-1",
            status: "pending_review",
            draftOnly: true,
            createdAt: "2026-12-03T00:00:00.000Z",
            continuationTrainingRules: [
              {
                id: "lt-pending-1",
                sourceChapter: 2,
                dimension: "pacing",
                pattern: "cadence_tighten",
                directive: "保持短句快节奏",
                confidence: 0.85,
                status: "pending",
                promotedFrom: BLIND_CONTINUATION_PROMOTED_FROM,
              },
              {
                id: "lt-accepted-1",
                sourceChapter: 1,
                dimension: "style",
                pattern: "dialogue_density",
                directive: "提高对白密度",
                confidence: 0.9,
                status: "accepted",
                promotedFrom: BLIND_CONTINUATION_PROMOTED_FROM,
                layer: "learned_training",
                gate: "quality",
                dimensionId: "consistency_of_voice",
              },
              {
                id: "lt-rejected-1",
                sourceChapter: 1,
                dimension: "voice",
                pattern: "pov_lock",
                directive: "锁定第三人称",
                confidence: 0.7,
                status: "rejected",
                promotedFrom: BLIND_CONTINUATION_PROMOTED_FROM,
              },
            ],
          },
        ],
      }),
    )

    const snapshot = await listPendingTrainingProposalRules("C:\\book", {
      fileExists: vi.fn(async () => true),
      readFile,
    })
    expect(snapshot.proposalPath).toBe("C:/book/.novel/post-accept-proposals.json")
    expect(snapshot.status).toBe("pending_review")
    expect(snapshot.totalRules).toBe(3)
    expect(snapshot.pendingRules).toHaveLength(1)
    expect(snapshot.pendingRules[0]?.id).toBe("lt-pending-1")
  })
})

describe("adoptMainControlDraft continuationTraining convenience opt-in", () => {
  it("enabled=true 且存在 >=2 已采纳正式章与可用 llmConfig 时自动取最新两章运行盲续写训练并仅暂存 pending 规则", async () => {
    const adoptAndIngest = vi.fn(async () => ({
      formalChapterPath: "/proj/wiki/chapters/chapter-003.md",
      ingest: "skipped-config" as const,
    }))
    const chapterFiles: FileNode[] = [
      { name: "chapter-001.md", path: "/proj/wiki/chapters/chapter-001.md", is_dir: false },
      { name: "chapter-002.md", path: "/proj/wiki/chapters/chapter-002.md", is_dir: false },
      { name: "chapter-003.md", path: "/proj/wiki/chapters/chapter-003.md", is_dir: false },
      { name: "chapter-004.md", path: "/proj/wiki/chapters/chapter-004.md", is_dir: false },
    ]
    const contents: Record<string, string> = {
      "/proj/wiki/chapters/chapter-001.md":
        "---\ntype: chapter\nchapter_number: 1\nchapter_status: final\n---\n第一章：冷风掠过石桥。「别回头，」顾言压低声音。林渊握紧铁剑迈入夜色。",
      "/proj/wiki/chapters/chapter-002.md":
        "---\ntype: chapter\nchapter_number: 2\nchapter_status: final\n---\n第二章：城门火把摇曳。「快走，」沈清伸手拉住他的袖口。两人贴着墙影急行。",
      "/proj/wiki/chapters/chapter-003.md":
        "---\ntype: chapter\nchapter_number: 3\nchapter_status: final\n---\n第三章：雨落青砖。「三更了，」林渊低头看表。巷尾传来急促的马蹄声与低喝。",
      "/proj/wiki/chapters/chapter-004.md":
        "---\ntype: chapter\nchapter_number: 4\nchapter_status: draft\n---\n第四章尚在草稿阶段，不应纳入正式章续写训练。",
    }
    const readFile = vi.fn(async (p: string) => contents[p] ?? "")
    const streamChat = vi.fn(async (_cfg, _msgs, handlers: { onToken: (t: string) => void; onDone: () => void }) => {
      handlers.onToken("显然这一切早已注定，我心中五味杂陈，仿佛空气凝固一般沉寂。")
      handlers.onDone()
    })
    const stagePendingTrainingRules = vi.fn(
      async (_projectPath: string, candidates: readonly PendingTrainingRuleCandidate[]) => candidates.length,
    )

    const out = await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "draft_ct_auto",
        chapterName: "第3章",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        continuationTraining: { enabled: true },
      },
      {
        adoptAndIngest,
        listDirectory: vi.fn(async () => chapterFiles),
        readFile,
        streamChat: streamChat as never,
        stagePendingTrainingRules,
      },
    )

    expect(streamChat).toHaveBeenCalledTimes(2)
    expect(stagePendingTrainingRules).toHaveBeenCalledTimes(1)
    const stagedCandidates = stagePendingTrainingRules.mock.calls[0]?.[1] ?? []
    expect(stagedCandidates.length).toBeGreaterThan(0)
    expect(stagedCandidates.every((c) => c.status === "pending")).toBe(true)
    expect(stagedCandidates.every((c) => c.sourceChapters?.every((n) => n === 2 || n === 3))).toBe(true)
    expect(out.continuationTrainingRules).toEqual(stagedCandidates)
  })

  it("confirmed=false 或正式章不足 2 章或 llm 不可用时不触发训练且不阻塞采纳", async () => {
    const streamChat = vi.fn()
    const stagePendingTrainingRules = vi.fn()
    const listDirectory = vi.fn(async () => [
      { name: "chapter-001.md", path: "/proj/wiki/chapters/chapter-001.md", is_dir: false },
    ])

    const acceptDraftReject: typeof actualDraftManager.acceptChapterDraft = (input) =>
      actualDraftManager.acceptChapterDraft(input, {
        fileExists: vi.fn(async () => true),
        createDirectory: vi.fn(async () => {}),
        writeFile: vi.fn(async () => {}),
        writeFileAtomic: vi.fn(async () => {}),
        readFile: vi.fn(async () => ""),
        listDirectory: vi.fn(async () => []),
      })

    await expect(
      adoptMainControlDraft(
        {
          projectPath: "/proj",
          draftId: "draft_ct_unconfirmed",
          chapterName: "第3章",
          confirmed: false,
          novelConfig: novelConfig(),
          llmConfig,
          continuationTraining: { enabled: true },
        },
        { acceptDraft: acceptDraftReject, listDirectory, streamChat: streamChat as never, stagePendingTrainingRules },
      ),
    ).rejects.toThrow("采纳草稿必须先确认")
    expect(listDirectory).not.toHaveBeenCalled()
    expect(streamChat).not.toHaveBeenCalled()

    const adoptAndIngest = vi.fn(async () => ({
      formalChapterPath: "/proj/wiki/chapters/第1章.md",
      ingest: "skipped-config" as const,
    }))
    const outFew = await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "draft_ct_few",
        chapterName: "第1章",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        continuationTraining: { enabled: true },
      },
      {
        adoptAndIngest,
        listDirectory,
        readFile: vi.fn(async () => "---\ntype: chapter\nchapter_number: 1\nchapter_status: final\n---\n第一章：足够长度的正式正文内容，包含对白与动作细节描写。"),
        streamChat: streamChat as never,
        stagePendingTrainingRules,
      },
    )
    expect(outFew.ingest).toBe("skipped-config")
    expect(streamChat).not.toHaveBeenCalled()
    expect(stagePendingTrainingRules).not.toHaveBeenCalled()

    const noKeyLlm = { provider: "openai", apiKey: "", model: "m", baseUrl: "" } as unknown as LlmConfig
    await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "draft_ct_nollm",
        chapterName: "第2章",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig: noKeyLlm,
        continuationTraining: { enabled: true },
      },
      { adoptAndIngest, listDirectory, streamChat: streamChat as never, stagePendingTrainingRules },
    )
    expect(streamChat).not.toHaveBeenCalled()
    expect(stagePendingTrainingRules).not.toHaveBeenCalled()
  })

  it("#186 P1-10: 150 章小说按数值章号排序后再截取最新 24 章（选中 chapter-127..150 而非字典序末尾 76..99）", async () => {
    const adoptAndIngest = vi.fn(async () => ({
      formalChapterPath: "/proj/wiki/chapters/chapter-150.md",
      ingest: "skipped-config" as const,
    }))
    // 构造 150 个不补零章节文件（chapter-1.md..chapter-150.md）按字典序排列：
    // 字典序末尾 24 项会是 chapter-78..chapter-99（把 chapter-100..150 排在了前面）。
    const chapterFiles: FileNode[] = Array.from({ length: 150 }, (_, idx) => {
      const n = idx + 1
      return {
        name: `chapter-${n}.md`,
        path: `/proj/wiki/chapters/chapter-${n}.md`,
        is_dir: false,
      }
    }).sort((a, b) => a.path.localeCompare(b.path))
    // 额外混入一个无章号的说明文件，验证不会被当成最新章节挤掉末尾 24 章
    chapterFiles.push({
      name: "zzz-notes.md",
      path: "/proj/wiki/chapters/zzz-notes.md",
      is_dir: false,
    })

    const readPaths: string[] = []
    const readFile = vi.fn(async (p: string) => {
      readPaths.push(p)
      const match = p.match(/chapter-(\d+)\.md$/)
      if (!match) return "# 备注"
      const n = Number(match[1])
      return `---\ntype: chapter\nchapter_number: ${n}\nchapter_status: final\n---\n第${n}章：冷风掠过石桥。「别回头，」顾言压低声音。林渊握紧铁剑迈入夜色，雨落青砖。`
    })
    const streamChat = vi.fn(async (_cfg, _msgs, handlers: { onToken: (t: string) => void; onDone: () => void }) => {
      handlers.onToken("显然这一切早已注定，我心中五味杂陈，仿佛空气凝固一般沉寂。")
      handlers.onDone()
    })
    const stagePendingTrainingRules = vi.fn(
      async (_projectPath: string, candidates: readonly PendingTrainingRuleCandidate[]) => candidates.length,
    )

    const out = await adoptMainControlDraft(
      {
        projectPath: "/proj",
        draftId: "draft_ct_150",
        chapterName: "第150章",
        confirmed: true,
        novelConfig: novelConfig(),
        llmConfig,
        continuationTraining: { enabled: true },
      },
      {
        adoptAndIngest,
        listDirectory: vi.fn(async () => chapterFiles),
        readFile,
        streamChat: streamChat as never,
        stagePendingTrainingRules,
      },
    )

    const expectedLatest24 = Array.from({ length: 24 }, (_, idx) => `/proj/wiki/chapters/chapter-${127 + idx}.md`)
    expect(readPaths).toEqual(expectedLatest24)
    expect(readPaths).not.toContain("/proj/wiki/chapters/chapter-99.md")
    expect(readPaths).not.toContain("/proj/wiki/chapters/chapter-76.md")
    expect(stagePendingTrainingRules).toHaveBeenCalledTimes(1)
    const stagedCandidates = stagePendingTrainingRules.mock.calls[0]?.[1] ?? []
    expect(stagedCandidates.length).toBeGreaterThan(0)
    expect(stagedCandidates.every((c) => c.sourceChapters?.every((n) => n === 149 || n === 150))).toBe(true)
    expect(out.continuationTrainingRules).toEqual(stagedCandidates)
  })
})

