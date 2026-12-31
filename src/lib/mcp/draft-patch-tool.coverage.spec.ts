// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import {
  MAX_DRAFT_PATCH_EDITS,
  MAX_DRAFT_PATCH_RESULT_CHARS,
  MAX_DRAFT_PATCH_TOTAL_EDIT_CHARS,
  runDraftPatch,
  type DraftPatchDeps,
} from "./draft-patch-tool"

const VALID_SHA = "a".repeat(64)

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "draft_1",
    chapterName: "第1章",
    content: "alpha\nbeta\ngamma",
    createdAt: 1000,
    status: "draft",
    ...overrides,
  }
}

function makeDeps(drafts: ChapterDraft[], overrides: Partial<DraftPatchDeps> = {}): Partial<DraftPatchDeps> {
  return {
    listDrafts: async () => drafts,
    loadStatus: async () => null,
    syncExternalDraft: async () => null,
    writeDraft: vi.fn(async (_pp, chapterName, content, meta) => ({
      id: "draft_next",
      chapterName,
      content,
      createdAt: 2000,
      status: "draft" as const,
      sourceConversationId: meta?.sourceConversationId,
      parentDraftId: meta?.parentDraftId,
      revisionRound: meta?.revisionRound,
    })),
    ...overrides,
  }
}

describe("draft-patch-tool — 参数与 edits 校验覆盖", () => {
  it("拒绝非法 draftId、expectedSha256、note 类型与 edits 数组边界", async () => {
    const base = { draftId: "draft_1", expectedSha256: VALID_SHA }
    await expect(runDraftPatch("/proj", { draftId: 123, expectedSha256: VALID_SHA, edits: [] })).rejects.toThrow("draftId")
    await expect(runDraftPatch("/proj", { draftId: "bad id!", expectedSha256: VALID_SHA, edits: [] })).rejects.toThrow("draftId")
    await expect(runDraftPatch("/proj", { draftId: "draft_1", expectedSha256: "short", edits: [] })).rejects.toThrow("expectedSha256")
    await expect(runDraftPatch("/proj", { ...base, edits: "bad" })).rejects.toThrow("非空数组")
    await expect(runDraftPatch("/proj", { ...base, edits: [] })).rejects.toThrow("非空数组")
    const tooMany = Array.from({ length: MAX_DRAFT_PATCH_EDITS + 1 }, () => ({ find: "a", replace: "b" }))
    await expect(runDraftPatch("/proj", { ...base, edits: tooMany })).rejects.toThrow("超过上限")
    await expect(runDraftPatch("/proj", { ...base, edits: [null] })).rejects.toThrow("必须是对象")
    await expect(runDraftPatch("/proj", { ...base, edits: [[]] })).rejects.toThrow("必须是对象")
    await expect(runDraftPatch("/proj", { ...base, edits: [{}] })).rejects.toThrow("必须提供")
    await expect(runDraftPatch("/proj", { ...base, edits: [{ find: "a", replace: "b", extra: 1 }] })).rejects.toThrow("未知字段")
    await expect(runDraftPatch("/proj", { ...base, edits: [{ find: "", replace: "b" }] })).rejects.toThrow("find")
    await expect(runDraftPatch("/proj", { ...base, edits: [{ find: "a", replace: 1 }] })).rejects.toThrow("replace")
    await expect(runDraftPatch("/proj", { ...base, edits: [{ find: "a", replace: "b", occurrence: 0 }] })).rejects.toThrow("occurrence")
    await expect(runDraftPatch("/proj", { ...base, edits: [{ find: "a", replace: "b", occurrence: 1.5 }] })).rejects.toThrow("occurrence")
    await expect(runDraftPatch("/proj", { ...base, edits: [{ startLine: 1, endLine: 1, replacement: "x", extra: 1 }] })).rejects.toThrow("未知字段")
    await expect(runDraftPatch("/proj", { ...base, edits: [{ startLine: 0, endLine: 1, replacement: "x" }] })).rejects.toThrow("startLine")
    await expect(runDraftPatch("/proj", { ...base, edits: [{ startLine: 2, endLine: 1, replacement: "x" }] })).rejects.toThrow("endLine")
    await expect(runDraftPatch("/proj", { ...base, edits: [{ startLine: 1, endLine: 1, replacement: 99 }] })).rejects.toThrow("replacement")
    await expect(
      runDraftPatch("/proj", {
        ...base,
        edits: [{ startLine: 1, endLine: 1, replacement: "x".repeat(MAX_DRAFT_PATCH_TOTAL_EDIT_CHARS + 1) }],
      }),
    ).rejects.toThrow("总字符数超过上限")
    await expect(
      runDraftPatch("/proj", { ...base, edits: [{ find: "a", replace: "b" }], note: 42 }),
    ).rejects.toThrow("note 必须是字符串")
  })
})

describe("draft-patch-tool — 确定性补丁边界、状态守卫与降级覆盖", () => {
  it("覆盖草稿缺失、非 draft 状态、未命中 find、occurrence 越界、行号越界与空正文/超长正文拒绝", async () => {
    const draft = makeDraft({ content: "alpha\nalpha\nbeta" })
    const sha = await computeCheckpointDigest(draft.content)

    await expect(
      runDraftPatch("/proj", { draftId: "missing", expectedSha256: sha, edits: [{ find: "alpha", replace: "x" }] }, makeDeps([draft])),
    ).rejects.toThrow("找不到草稿")

    const savedDraft = makeDraft({ status: "saved" })
    await expect(
      runDraftPatch("/proj", { draftId: savedDraft.id, expectedSha256: sha, edits: [{ find: "alpha", replace: "x" }] }, makeDeps([savedDraft])),
    ).rejects.toThrow("仅允许对 status=\"draft\"")

    await expect(
      runDraftPatch("/proj", { draftId: draft.id, expectedSha256: sha, edits: [{ find: "zzz", replace: "x" }] }, makeDeps([draft])),
    ).rejects.toThrow("未在原草稿中找到")

    await expect(
      runDraftPatch("/proj", { draftId: draft.id, expectedSha256: sha, edits: [{ find: "alpha", replace: "x", occurrence: 3 }] }, makeDeps([draft])),
    ).rejects.toThrow("越界")

    await expect(
      runDraftPatch("/proj", { draftId: draft.id, expectedSha256: sha, edits: [{ startLine: 1, endLine: 9, replacement: "x" }] }, makeDeps([draft])),
    ).rejects.toThrow("行号范围")

    await expect(
      runDraftPatch("/proj", { draftId: draft.id, expectedSha256: sha, edits: [{ startLine: 1, endLine: 3, replacement: "   " }] }, makeDeps([draft])),
    ).rejects.toThrow("不能为空")

    // 同起点不同终点排序 + 零长度同起点同终点重叠检测
    const emptyLineDraft = makeDraft({ content: "foo bar\n\nend" })
    const emptySha = await computeCheckpointDigest(emptyLineDraft.content)
    await expect(
      runDraftPatch(
        "/proj",
        {
          draftId: emptyLineDraft.id,
          expectedSha256: emptySha,
          edits: [
            { find: "foo bar", replace: "1" },
            { find: "foo", replace: "2" },
          ],
        },
        makeDeps([emptyLineDraft]),
      ),
    ).rejects.toThrow("DRAFT_PATCH_OVERLAPPING_EDITS")

    await expect(
      runDraftPatch(
        "/proj",
        {
          draftId: emptyLineDraft.id,
          expectedSha256: emptySha,
          edits: [
            { startLine: 2, endLine: 2, replacement: "A" },
            { startLine: 2, endLine: 2, replacement: "B" },
          ],
        },
        makeDeps([emptyLineDraft]),
      ),
    ).rejects.toThrow("DRAFT_PATCH_OVERLAPPING_EDITS")

    // 应用编辑后总长度超过 MAX_DRAFT_PATCH_RESULT_CHARS
    const baseLen = MAX_DRAFT_PATCH_RESULT_CHARS - 10
    const bigDraft = makeDraft({ content: "Z".repeat(baseLen) })
    const bigSha = await computeCheckpointDigest(bigDraft.content)
    await expect(
      runDraftPatch(
        "/proj",
        {
          draftId: bigDraft.id,
          expectedSha256: bigSha,
          edits: [{ startLine: 1, endLine: 1, replacement: "X".repeat(baseLen + 20) }],
        },
        makeDeps([bigDraft]),
      ),
    ).rejects.toThrow("总字符数超过上限")

    const nearMaxDraft = makeDraft({ content: `HEAD\n${"Y".repeat(MAX_DRAFT_PATCH_RESULT_CHARS - 50)}` })
    const nearSha = await computeCheckpointDigest(nearMaxDraft.content)
    await expect(
      runDraftPatch(
        "/proj",
        {
          draftId: nearMaxDraft.id,
          expectedSha256: nearSha,
          edits: [{ startLine: 1, endLine: 1, replacement: "W".repeat(100) }],
        },
        makeDeps([nearMaxDraft]),
      ),
    ).rejects.toThrow("正文长度超过上限")
  })

  it("覆盖 LF 换行归一、loadStatus 缺失(ENOENT)降级、acp: 会话保留、空白 note 归一与无章号 chapterNumber=null", async () => {
    const draft = makeDraft({
      chapterName: "楔子无编号",
      content: "line1\nline2\nline3",
      sourceConversationId: "acp:conv-42",
    })
    const sha = await computeCheckpointDigest(draft.content)
    const writeSpy = vi.fn(async (_pp: string, chapterName: string, content: string, meta?: { sourceConversationId?: string; parentDraftId?: string; revisionRound?: number }) => ({
      id: "draft_lf",
      chapterName,
      content,
      createdAt: 2000,
      status: "draft" as const,
      sourceConversationId: meta?.sourceConversationId,
      parentDraftId: meta?.parentDraftId,
      revisionRound: meta?.revisionRound,
    }))

    const res = await runDraftPatch(
      "/proj",
      {
        draftId: draft.id,
        expectedSha256: sha,
        edits: [{ startLine: 2, endLine: 2, replacement: "rowA\r\nrowB" }],
        note: "   ",
      },
      {
        listDrafts: async () => [draft],
        loadStatus: async () => {
          throw new Error("ENOENT: no such file or directory")
        },
        syncExternalDraft: async () => null,
        writeDraft: writeSpy,
      },
    )

    expect(res.note).toBeNull()
    expect(res.chapterNumber).toBeNull()
    expect(writeSpy).toHaveBeenCalledWith(
      "/proj",
      "楔子无编号",
      "line1\nrowA\nrowB\nline3",
      expect.objectContaining({ sourceConversationId: "acp:conv-42" }),
    )
  })

  it("DEF-W2-014: loadStatus 非 ENOENT/损坏或 syncExternalDraft 失败时 fail-closed 拒放行", async () => {
    const draft = makeDraft({ content: "alpha\nbeta\ngamma" })
    const sha = await computeCheckpointDigest(draft.content)
    const writeSpy = vi.fn()

    await expect(
      runDraftPatch(
        "/proj",
        { draftId: draft.id, expectedSha256: sha, edits: [{ find: "beta", replace: "BETA" }] },
        {
          listDrafts: async () => [draft],
          loadStatus: async () => {
            throw new Error("EACCES: permission denied")
          },
          syncExternalDraft: async () => null,
          writeDraft: writeSpy,
        },
      ),
    ).rejects.toThrow(/HARD_FUSE_STATUS_UNREADABLE/)
    expect(writeSpy).not.toHaveBeenCalled()

    await expect(
      runDraftPatch(
        "/proj",
        { draftId: draft.id, expectedSha256: sha, edits: [{ find: "beta", replace: "BETA" }] },
        {
          listDrafts: async () => [draft],
          loadStatus: async () => ({ corrupt: true }) as never,
          syncExternalDraft: async () => null,
          writeDraft: writeSpy,
        },
      ),
    ).rejects.toThrow(/HARD_FUSE_STATUS_UNREADABLE/)
    expect(writeSpy).not.toHaveBeenCalled()

    await expect(
      runDraftPatch(
        "/proj",
        { draftId: draft.id, expectedSha256: sha, edits: [{ find: "beta", replace: "BETA" }] },
        makeDeps([draft], {
          syncExternalDraft: async () => {
            throw new Error("EIO: sync failed")
          },
        }),
      ),
    ).rejects.toThrow(/HARD_FUSE_STATUS_SYNC_FAILED/)
  })

  it("Wave D: 派生自非最新活跃草稿时返回 STALE_BASE_DRAFT 并发预警", async () => {
    const older = makeDraft({ id: "d_older", createdAt: 1000 })
    const newer = makeDraft({ id: "d_newer", createdAt: 5000, content: "newer content" })
    const sha = await computeCheckpointDigest(older.content)
    const res = await runDraftPatch(
      "/proj",
      { draftId: older.id, expectedSha256: sha, edits: [{ find: "beta", replace: "BETA" }] },
      makeDeps([older, newer]),
    )
    expect(res.concurrencyWarning?.code).toBe("STALE_BASE_DRAFT")
    expect(res.concurrencyWarning?.latestDraftId).toBe("d_newer")
    expect(res.workflowHint).toContain("并发预警")

    const listFailRes = await runDraftPatch(
      "/proj",
      { draftId: older.id, expectedSha256: sha, edits: [{ find: "beta", replace: "BETA" }] },
      makeDeps([older], {
        readDraft: async () => older,
        listDrafts: async () => {
          throw new Error("list failed")
        },
      }),
    )
    expect(listFailRes.concurrencyWarning).toBeNull()

    const listUndefRes = await runDraftPatch(
      "/proj",
      { draftId: older.id, expectedSha256: sha, edits: [{ find: "beta", replace: "BETA" }] },
      makeDeps([older], {
        readDraft: async () => older,
        listDrafts: async () => undefined as never,
      }),
    )
    expect(listUndefRes.concurrencyWarning).toBeNull()
  })

  it("Issue #193.5c: find/replace normalizes EOLs to target draft dominantEol (LF snippet against CRLF draft preserves pure CRLF)", async () => {
    const crlfDraft = makeDraft({
      id: "draft_crlf",
      content: "第一段寒风吹过。\r\n第二段林墨握紧剑柄。\r\n第三段雨声渐密。",
    })
    const crlfSha = await computeCheckpointDigest(crlfDraft.content)
    const crlfWriteSpy = vi.fn(async (_pp: string, chapterName: string, content: string) => ({
      id: "draft_crlf_next",
      chapterName,
      content,
      createdAt: 2000,
      status: "draft" as const,
    }))

    const crlfRes = await runDraftPatch(
      "/proj",
      {
        draftId: crlfDraft.id,
        expectedSha256: crlfSha,
        edits: [
          {
            find: "第一段寒风吹过。\n第二段林墨握紧剑柄。",
            replace: "第一段北风卷雪。\n第二段林墨拔剑出鞘。",
          },
        ],
      },
      makeDeps([crlfDraft], { writeDraft: crlfWriteSpy }),
    )
    expect(crlfRes.draftId).toBe("draft_crlf_next")
    // #210-6：workflowHint 引导统一使用规范组合工具 gate.check(action: "mechanical", ...)
    expect(crlfRes.workflowHint).toContain('gate.check(action: "mechanical", draftId="draft_crlf_next", detailLevel="compact")')
    expect(crlfRes.workflowHint).not.toContain("gate.check_mechanical")
    const writtenCrlf = crlfWriteSpy.mock.calls[0]?.[2] as string
    expect(writtenCrlf).toBe("第一段北风卷雪。\r\n第二段林墨拔剑出鞘。\r\n第三段雨声渐密。")
    expect(writtenCrlf.replace(/\r\n/g, "")).not.toContain("\n")

    // Reverse: CRLF snippet against LF draft preserves pure LF
    const lfDraft = makeDraft({
      id: "draft_lf_only",
      content: "第一段寒风吹过。\n第二段林墨握紧剑柄。\n第三段雨声渐密。",
    })
    const lfSha = await computeCheckpointDigest(lfDraft.content)
    const lfWriteSpy = vi.fn(async (_pp: string, chapterName: string, content: string) => ({
      id: "draft_lf_next",
      chapterName,
      content,
      createdAt: 2000,
      status: "draft" as const,
    }))

    await runDraftPatch(
      "/proj",
      {
        draftId: lfDraft.id,
        expectedSha256: lfSha,
        edits: [
          {
            find: "第一段寒风吹过。\r\n第二段林墨握紧剑柄。",
            replace: "第一段北风卷雪。\r\n第二段林墨拔剑出鞘。",
          },
        ],
      },
      makeDeps([lfDraft], { writeDraft: lfWriteSpy }),
    )
    const writtenLf = lfWriteSpy.mock.calls[0]?.[2] as string
    expect(writtenLf).toBe("第一段北风卷雪。\n第二段林墨拔剑出鞘。\n第三段雨声渐密。")
    expect(writtenLf).not.toContain("\r")
  })
})
