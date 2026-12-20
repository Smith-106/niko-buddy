// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import type { ChapterDraft } from "../lifecycle-types"
import {
  handleSurgicalDiffDraft,
  handleSurgicalListDrafts,
  handleSurgicalPatchDraft,
  handleSurgicalReadDraft,
} from "./main-control-draft-surgical"

const SAMPLE_DRAFTS: ChapterDraft[] = [
  {
    id: "draft-1",
    chapterName: "第1章 起风",
    content: "第一行\n第二行\n第三行",
    status: "draft",
    createdAt: 1735689600000,
    revisionRound: 2,
    parentDraftId: "draft-0",
    adoptionGate: {
      status: "passed",
    },
  },
  {
    id: "draft-2",
    chapterName: "第2章 落雨",
    content: "已采纳正文",
    status: "saved",
    createdAt: 1735776000000,
  },
]

describe("main-control-draft-surgical", () => {
  it("list_drafts 支持状态筛选、分页与非法 status 拒绝", async () => {
    const listDrafts = vi.fn().mockResolvedValue(SAMPLE_DRAFTS)

    expect(await handleSurgicalListDrafts("/proj", { status: "bogus" }, { listDrafts })).toContain(
      "status 仅支持",
    )

    const draftOnly = JSON.parse(await handleSurgicalListDrafts("/proj", {}, { listDrafts })) as {
      ok: boolean
      total: number
      hasMore: boolean
      drafts: Array<{ draftId: string; revisionRound: number; adoptionGateStatus: string; parentDraftId: string | null }>
    }
    expect(draftOnly.ok).toBe(true)
    expect(draftOnly.total).toBe(1)
    expect(draftOnly.hasMore).toBe(false)
    expect(draftOnly.drafts[0]).toMatchObject({
      draftId: "draft-1",
      revisionRound: 2,
      parentDraftId: "draft-0",
      adoptionGateStatus: "passed",
    })

    const allPaged = JSON.parse(
      await handleSurgicalListDrafts("/proj", { status: "all", offset: 0, limit: 1 }, { listDrafts }),
    ) as { total: number; hasMore: boolean; drafts: Array<{ draftId: string }> }
    expect(allPaged.total).toBe(2)
    expect(allPaged.hasMore).toBe(true)
    expect(allPaged.drafts).toHaveLength(1)

    const savedOnly = JSON.parse(
      await handleSurgicalListDrafts("/proj", { status: "saved", offset: 0, limit: 10 }, { listDrafts }),
    ) as { drafts: Array<{ revisionRound: number; parentDraftId: null; adoptionGateStatus: string }> }
    expect(savedOnly.drafts[0]).toMatchObject({
      revisionRound: 0,
      parentDraftId: null,
      adoptionGateStatus: "unassessed",
    })
  })

  it("read_draft 校验缺失参数与未找到场景，并支持按行切片与返回 bodySha256", async () => {
    const readDraft = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(SAMPLE_DRAFTS[0])
      .mockResolvedValueOnce(SAMPLE_DRAFTS[1])

    expect(await handleSurgicalReadDraft("/proj", {}, { readDraft })).toContain("必须提供 draftId")
    expect(await handleSurgicalReadDraft("/proj", { draftId: "missing" }, { readDraft })).toContain("未找到草稿")

    const sliced = JSON.parse(
      await handleSurgicalReadDraft("/proj", { draftId: "draft-1", offset: 2, limit: 1 }, { readDraft }),
    ) as {
      ok: boolean
      totalLines: number
      returnedLines: number
      hasMore: boolean
      content: string
      bodySha256: string
    }
    expect(sliced.ok).toBe(true)
    expect(sliced.totalLines).toBe(3)
    expect(sliced.returnedLines).toBe(1)
    expect(sliced.hasMore).toBe(true)
    expect(sliced.content).toBe("第二行")
    expect(sliced.bodySha256).toMatch(/^[a-f0-9]{64}$/)

    const fullDefault = JSON.parse(
      await handleSurgicalReadDraft("/proj", { draftId: "draft-2" }, { readDraft }),
    ) as {
      revisionRound: number
      parentDraftId: null
      adoptionGate: { status: string }
      hasMore: boolean
    }
    expect(fullDefault.revisionRound).toBe(0)
    expect(fullDefault.parentDraftId).toBeNull()
    expect(fullDefault.adoptionGate).toEqual({ status: "unassessed" })
    expect(fullDefault.hasMore).toBe(false)
  })

  it("diff_draft 透传可选参数并校验必填 draftId", async () => {
    const runDraftDiff = vi.fn().mockResolvedValue({
      draftId: "draft-1",
      againstDraftId: "draft-0",
      diff: "+新增",
    })
    expect(await handleSurgicalDiffDraft("/proj", {}, { runDraftDiff })).toContain("必须提供 draftId")

    const raw = await handleSurgicalDiffDraft(
      "/proj",
      { draftId: "draft-1", againstDraftId: "draft-0", contextLines: 3, maxChars: 2000 },
      { runDraftDiff },
    )
    expect(runDraftDiff).toHaveBeenCalledWith("/proj", {
      draftId: "draft-1",
      againstDraftId: "draft-0",
      contextLines: 3,
      maxChars: 2000,
    })
    expect(JSON.parse(raw)).toMatchObject({ ok: true, action: "diff_draft", draftId: "draft-1" })
  })

  it("patch_draft 严格校验必填参数并委托 runDraftPatch 返回 Draft-first 标记", async () => {
    const runDraftPatch = vi.fn().mockResolvedValue({
      draftId: "draft-3",
      parentDraftId: "draft-1",
      revisionRound: 3,
    })

    expect(await handleSurgicalPatchDraft("/proj", {}, { runDraftPatch })).toContain("必须提供 draftId")
    expect(await handleSurgicalPatchDraft("/proj", { draftId: "draft-1" }, { runDraftPatch })).toContain(
      "expectedSha256",
    )
    expect(
      await handleSurgicalPatchDraft(
        "/proj",
        { draftId: "draft-1", expectedSha256: "a".repeat(64), edits: [] },
        { runDraftPatch },
      ),
    ).toContain("非空 edits 数组")

    const raw = await handleSurgicalPatchDraft(
      "/proj",
      {
        draftId: "draft-1",
        expectedSha256: "a".repeat(64),
        edits: [{ find: "第一行", replace: "修订第一行" }],
        note: "修复人物口吻",
      },
      { runDraftPatch },
    )
    expect(runDraftPatch).toHaveBeenCalledWith("/proj", {
      draftId: "draft-1",
      expectedSha256: "a".repeat(64),
      edits: [{ find: "第一行", replace: "修订第一行" }],
      note: "修复人物口吻",
    })
    expect(JSON.parse(raw)).toMatchObject({
      ok: true,
      action: "patch_draft",
      draftOnly: true,
      manualAdoptRequired: true,
      draftId: "draft-3",
    })
  })
})
