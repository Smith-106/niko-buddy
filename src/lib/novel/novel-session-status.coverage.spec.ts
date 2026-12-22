// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import { buildDecisionGates } from "./chapter/deep-chapter-decision-gates"
import type { DeepChapterGenerationResumeCheckpoint } from "./chapter/deep-chapter-generation"
import type { NovelReviewResult } from "./review/review-adapter"

const fsState = vi.hoisted(() => {
  const fileMap = new Map<string, string>()
  return {
    fileMap,
    stripParsedReviewFields: false,
    isTauriValue: false,
    listenHandler: null as ((event: { payload?: { projectId?: string } }) => void) | null,
    createDirectory: vi.fn<typeof import("@/commands/fs").createDirectory>(async () => {}),
    readFile: vi.fn<typeof import("@/commands/fs").readFile>(async (path) => {
      const content = fileMap.get(path)
      if (content === undefined) throw new Error(`ENOENT: ${path}`)
      return content
    }),
    writeFileAtomic: vi.fn<typeof import("@/commands/fs").writeFileAtomic>(async (path, content) => {
      fileMap.set(path, content)
    }),
    writeFilesAtomic: vi.fn<typeof import("@/commands/fs").writeFilesAtomic>(async (files) => {
      for (const [path, content] of files) fileMap.set(path, content)
    }),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/commands/fs")>()),
  createDirectory: fsState.createDirectory,
  readFile: fsState.readFile,
  writeFileAtomic: fsState.writeFileAtomic,
  writeFilesAtomic: fsState.writeFilesAtomic,
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => fsState.isTauriValue,
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, cb: (event: { payload?: { projectId?: string } }) => void) => {
    fsState.listenHandler = cb
    return () => {
      fsState.listenHandler = null
    }
  }),
}))

vi.mock("./pipeline/novel-session-status-validation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pipeline/novel-session-status-validation")>()
  return {
    ...actual,
    parseNovelDraftArtifact: (raw: string) => {
      const parsed = actual.parseNovelDraftArtifact(raw)
      if (!parsed || !fsState.stripParsedReviewFields) return parsed
      return {
        ...parsed,
        review_results: undefined,
        decision_gates: undefined,
      } as unknown as typeof parsed
    },
    getManagedDraftAdoptionGate: async (draft: Parameters<typeof actual.getManagedDraftAdoptionGate>[0]) => {
      if (fsState.stripParsedReviewFields) return "passed"
      return actual.getManagedDraftAdoptionGate(draft)
    },
  }
})

import {
  acceptDeepChapterDraft,
  loadNovelDraftArtifact,
  mergeNovelSessionStatusAtomically,
  recordManagedDraftAdoptionGate,
  registerManagedCampaignDraft,
  rejectDeepChapterDraft,
  subscribeStatusJson,
} from "./novel-session-status"

const PROJECT = "E:/NovelW30"
const STATUS_PATH = `${PROJECT}/.novel/status.json`

function makeCheckpoint(withReviews: boolean): DeepChapterGenerationResumeCheckpoint {
  const review: NovelReviewResult = {
    severity: "warning",
    type: "pacing",
    message: "节奏略缓",
    relatedMemory: "",
    evidence: "",
    suggestion: "压缩过渡",
  }
  const base: DeepChapterGenerationResumeCheckpoint = {
    stage: "completed",
    chapterNumber: 3,
    taskBrief: "任务书",
    draftContent: "正文",
  } as unknown as DeepChapterGenerationResumeCheckpoint
  if (withReviews) {
    base.reviewResults = [review]
    base.decisionGates = buildDecisionGates([review], 0)
  }
  return base
}

beforeEach(() => {
  fsState.fileMap.clear()
  fsState.stripParsedReviewFields = false
  fsState.createDirectory.mockClear()
  fsState.writeFileAtomic.mockClear()
  fsState.writeFilesAtomic.mockClear()
  fsState.readFile.mockReset()
  fsState.readFile.mockImplementation(async (path) => {
    const content = fsState.fileMap.get(path)
    if (content === undefined) throw new Error(`ENOENT: ${path}`)
    return content
  })
})

describe("novel-session-status w30 coverage branches", () => {
  it("registerManagedCampaignDraft 覆盖同 conversationId 覆写时落盘 superseded 草稿文件", async () => {
    const firstPath = await registerManagedCampaignDraft({
      projectPath: PROJECT,
      conversationId: "conv-sup",
      userRequest: "写第1章",
      chapterNumber: 1,
      finalContent: "第一版正文内容，足够长以区分哈希。",
      finalConsistencyReviewed: true,
    })
    expect(firstPath).toContain("conv-sup.json")

    // 模拟异 session 既有草稿，使再次 registerManagedCampaignDraft 走 superseded 审计拷贝分支
    const prevDraft = JSON.parse(fsState.fileMap.get(firstPath)!) as Record<string, unknown>
    prevDraft.session_id = "legacy-other-session"
    fsState.fileMap.set(firstPath, JSON.stringify(prevDraft))

    await registerManagedCampaignDraft({
      projectPath: PROJECT,
      conversationId: "conv-sup",
      userRequest: "重写第1章",
      chapterNumber: 1,
      finalContent: "第二版正文内容，与第一版完全不同。",
      finalConsistencyReviewed: true,
    })

    const supersededKeys = [...fsState.fileMap.keys()].filter((k) => k.includes("superseded"))
    expect(supersededKeys.length).toBeGreaterThanOrEqual(1)
  })

  it("loadDraftForWrite 非缺失错误上抛、loadNovelSessionStatusDetailed exactForWrite 读错上抛、损坏状态拒收与复核回读不一致抛错", async () => {
    // 1) exactForWrite 读 status.json 遇到非 ENOENT 权限错误 -> L581 直接上抛
    fsState.readFile.mockImplementationOnce(async () => {
      throw new Error("EACCES: status permission denied")
    })
    await expect(
      acceptDeepChapterDraft({
        projectPath: PROJECT,
        conversationId: "conv-err",
        userRequest: "采纳",
        chapterNumber: 1,
        formalChapterPath: `${PROJECT}/wiki/chapters/ch1.md`,
        finalChapterContent: "",
        writeVerifiedChapter: async () => async () => {},
      }),
    ).rejects.toThrow("EACCES")

    // 2) status.json 损坏 -> acceptDeepChapterDraft L882 拒收
    fsState.fileMap.set(STATUS_PATH, "{broken-json")
    await expect(
      acceptDeepChapterDraft({
        projectPath: PROJECT,
        conversationId: "conv-corrupt",
        userRequest: "采纳",
        chapterNumber: 1,
        formalChapterPath: `${PROJECT}/wiki/chapters/ch1.md`,
        finalChapterContent: "",
        writeVerifiedChapter: async () => async () => {},
      }),
    ).rejects.toThrow("Cannot accept with an unreadable session status")
    fsState.fileMap.clear()

    // 3) loadDraftForWrite 遇到非 ENOENT 错误 -> L445 false 上抛
    const draftPath = await registerManagedCampaignDraft({
      projectPath: PROJECT,
      conversationId: "conv-gate",
      userRequest: "写第2章",
      chapterNumber: 2,
      finalContent: "第二章正文。",
      finalConsistencyReviewed: true,
    })
    const reviewed = (await loadNovelDraftArtifact(PROJECT, "conv-gate"))!
    expect(reviewed).not.toBeNull()

    fsState.readFile.mockImplementationOnce(async () => {
      throw new Error("EIO: disk failure")
    })
    await expect(
      recordManagedDraftAdoptionGate({
        projectPath: PROJECT,
        reviewed,
        chapterNumber: 2,
        decisionGates: buildDecisionGates([], 0),
        reviewResults: [],
        finalConsistencyReviewed: true,
      }),
    ).rejects.toThrow("EIO")

    // 4) recordManagedDraftAdoptionGate 写后回读字节不一致 -> L490 抛错
    let draftReads = 0
    fsState.readFile.mockImplementation(async (p) => {
      if (p === draftPath) {
        draftReads += 1
        if (draftReads === 2) return '{"tampered":true}'
      }
      const val = fsState.fileMap.get(p)
      if (val === undefined) throw new Error(`ENOENT: ${p}`)
      return val
    })
    await expect(
      recordManagedDraftAdoptionGate({
        projectPath: PROJECT,
        reviewed,
        chapterNumber: 2,
        decisionGates: buildDecisionGates([], 0),
        reviewResults: [],
        finalConsistencyReviewed: true,
      }),
    ).rejects.toThrow("Could not verify the saved draft review")
  })

  it("acceptDeepChapterDraft 与 rejectDeepChapterDraft 覆盖 review_results / decision_gates 经 checkpoint 与默认值回退", async () => {
    // A) accept: draft 缺省 -> checkpoint 提供
    await registerManagedCampaignDraft({
      projectPath: PROJECT,
      conversationId: "conv-acc-cp",
      userRequest: "第3章",
      chapterNumber: 3,
      finalContent: "第三章正文A。",
      finalConsistencyReviewed: true,
    })
    fsState.stripParsedReviewFields = true
    const accCp = await acceptDeepChapterDraft({
      projectPath: PROJECT,
      conversationId: "conv-acc-cp",
      userRequest: "第3章",
      chapterNumber: 3,
      formalChapterPath: `${PROJECT}/wiki/chapters/chapter-03.md`,
      finalChapterContent: "---\ntype: chapter\nchapter_number: 3\nchapter_status: final\n---\n第三章正文A。",
      resumeCheckpoint: makeCheckpoint(true),
      writeVerifiedChapter: async () => async () => {},
    })
    fsState.stripParsedReviewFields = false
    expect(accCp.session_id).toBeTruthy()
    const accCpDraft = await loadNovelDraftArtifact(PROJECT, "conv-acc-cp")
    expect(accCpDraft?.draft_status).toBe("accepted")
    expect(accCpDraft?.review_results).toHaveLength(1)

    // B) accept: draft 与 checkpoint 均缺省 -> [] / base.decision_gates
    fsState.fileMap.clear()
    await registerManagedCampaignDraft({
      projectPath: PROJECT,
      conversationId: "conv-acc-def",
      userRequest: "第3章",
      chapterNumber: 3,
      finalContent: "第三章正文B。",
      finalConsistencyReviewed: true,
    })
    fsState.stripParsedReviewFields = true
    const accDef = await acceptDeepChapterDraft({
      projectPath: PROJECT,
      conversationId: "conv-acc-def",
      userRequest: "第3章",
      chapterNumber: 3,
      formalChapterPath: `${PROJECT}/wiki/chapters/chapter-03.md`,
      finalChapterContent: "---\ntype: chapter\nchapter_number: 3\nchapter_status: final\n---\n第三章正文B。",
      resumeCheckpoint: makeCheckpoint(false),
      writeVerifiedChapter: async () => async () => {},
    })
    fsState.stripParsedReviewFields = false
    expect(accDef.session_id).toBeTruthy()
    const accDefDraft = await loadNovelDraftArtifact(PROJECT, "conv-acc-def")
    expect(accDefDraft?.draft_status).toBe("accepted")
    expect(accDefDraft?.review_results).toEqual([])

    // C) reject: draft 缺省 -> checkpoint 提供
    fsState.fileMap.clear()
    await registerManagedCampaignDraft({
      projectPath: PROJECT,
      conversationId: "conv-rej-cp",
      userRequest: "第3章",
      chapterNumber: 3,
      finalContent: "第三章正文C。",
      finalConsistencyReviewed: true,
    })
    fsState.stripParsedReviewFields = true
    const rejCp = await rejectDeepChapterDraft({
      projectPath: PROJECT,
      conversationId: "conv-rej-cp",
      userRequest: "第3章",
      chapterNumber: 3,
      resumeCheckpoint: makeCheckpoint(true),
    })
    fsState.stripParsedReviewFields = false
    expect(rejCp.session_id).toBeTruthy()
    const rejCpDraft = await loadNovelDraftArtifact(PROJECT, "conv-rej-cp")
    expect(rejCpDraft?.draft_status).toBe("rejected")
    expect(rejCpDraft?.review_results).toHaveLength(1)

    // D) reject: draft 与 checkpoint 均缺省 -> [] / base.decision_gates
    fsState.fileMap.clear()
    await registerManagedCampaignDraft({
      projectPath: PROJECT,
      conversationId: "conv-rej-def",
      userRequest: "第3章",
      chapterNumber: 3,
      finalContent: "第三章正文D。",
      finalConsistencyReviewed: true,
    })
    fsState.stripParsedReviewFields = true
    const rejDef = await rejectDeepChapterDraft({
      projectPath: PROJECT,
      conversationId: "conv-rej-def",
      userRequest: "第3章",
      chapterNumber: 3,
      resumeCheckpoint: makeCheckpoint(false),
    })
    fsState.stripParsedReviewFields = false
    expect(rejDef.session_id).toBeTruthy()
    const rejDefDraft = await loadNovelDraftArtifact(PROJECT, "conv-rej-def")
    expect(rejDefDraft?.draft_status).toBe("rejected")
    expect(rejDefDraft?.review_results).toEqual([])
  })

  it("覆盖 canReuseDecisionSession / resolveDecisionBaseStatus：sessionId 匹配、不匹配、缺省与无既有状态分支", async () => {
    const seedDraft = async (conversationId: string, chapterNumber: number) => {
      await registerManagedCampaignDraft({
        projectPath: PROJECT,
        conversationId,
        userRequest: `写第${chapterNumber}章`,
        chapterNumber,
        finalContent: `第${chapterNumber}章正文内容。`,
        finalConsistencyReviewed: true,
      })
    }

    // 1) 无既有 status.json + 显式 sessionId -> resolveDecisionBaseStatus 直接使用 input.sessionId
    await seedDraft("conv-decision-1", 1)
    fsState.fileMap.delete(STATUS_PATH)
    const freshWithId = await rejectDeepChapterDraft({
      projectPath: PROJECT,
      conversationId: "conv-decision-1",
      userRequest: "写第1章",
      chapterNumber: 1,
      sessionId: "sess-explicit-1",
    })
    expect(freshWithId.session_id).toBe("sess-explicit-1")

    // 2) 已有状态 + 匹配 sessionId -> canReuseDecisionSession 命中 session_id === input.sessionId (true)
    await seedDraft("conv-decision-1", 1)
    const reusedById = await rejectDeepChapterDraft({
      projectPath: PROJECT,
      conversationId: "conv-decision-1",
      userRequest: "写第1章",
      chapterNumber: 1,
      sessionId: "sess-explicit-1",
    })
    expect(reusedById.session_id).toBe("sess-explicit-1")

    // 3) 已有状态 + 不匹配 sessionId -> canReuseDecisionSession 返回 false，使用新 sessionId 重建基线
    await seedDraft("conv-decision-1", 1)
    const switchedById = await rejectDeepChapterDraft({
      projectPath: PROJECT,
      conversationId: "conv-decision-1",
      userRequest: "写第1章",
      chapterNumber: 1,
      sessionId: "sess-explicit-2",
    })
    expect(switchedById.session_id).toBe("sess-explicit-2")

    // 4) 已有状态 + 未传 sessionId -> 沿用 draft.session_id 复用既有状态
    await seedDraft("conv-decision-1", 1)
    const reusedByDraft = await rejectDeepChapterDraft({
      projectPath: PROJECT,
      conversationId: "conv-decision-1",
      userRequest: "写第1章",
      chapterNumber: 1,
    })
    expect(reusedByDraft.session_id).toBe("sess-explicit-2")

    // 5) 无既有 status.json + 未传 sessionId -> 沿用 draft.session_id 重建基线
    fsState.fileMap.delete(STATUS_PATH)
    await seedDraft("conv-decision-2", 2)
    fsState.fileMap.delete(STATUS_PATH)
    const freshFromDraft = await rejectDeepChapterDraft({
      projectPath: PROJECT,
      conversationId: "conv-decision-2",
      userRequest: "写第2章",
      chapterNumber: 2,
    })
    expect(freshFromDraft.session_id).toMatch(/^novel-/)
  })

  it("覆盖 mergeNovelSessionStatusAtomically 空盘直写与 watchNovelSessionStatus 非 Tauri/异常兜底", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      // 1) mergeNovelSessionStatusAtomically 在无既有 status.json 时直接落盘 localStatus
      await registerManagedCampaignDraft({
        projectPath: PROJECT,
        conversationId: "conv-merge-seed",
        userRequest: "第1章",
        chapterNumber: 1,
        finalContent: "内容",
        finalConsistencyReviewed: true,
      })
      const seeded = await rejectDeepChapterDraft({
        projectPath: PROJECT,
        conversationId: "conv-merge-seed",
        userRequest: "第1章",
        chapterNumber: 1,
      })
      fsState.fileMap.delete(STATUS_PATH)
      const merged = await mergeNovelSessionStatusAtomically(PROJECT, null, seeded)
      expect(merged.session_id).toBe(seeded.session_id)

      // 2) subscribeStatusJson: 非 Tauri 返回空退订函数
      fsState.isTauriValue = false
      const noopUnsub = await subscribeStatusJson(PROJECT, () => {})
      expect(typeof noopUnsub).toBe("function")
      noopUnsub()

      // 3) subscribeStatusJson: Tauri 环境下跨项目事件忽略 + onStatus 抛错与重载抛错均告警不崩
      fsState.isTauriValue = true
      const unsub = await subscribeStatusJson(PROJECT, async () => {
        throw new Error("onStatus-boom")
      })
      fsState.listenHandler?.({ payload: { projectId: "E:/OtherProject" } })
      fsState.listenHandler?.({ payload: { projectId: PROJECT } })
      await new Promise((r) => setTimeout(r, 30))
      expect(warnSpy).toHaveBeenCalled()
      unsub()
    } finally {
      fsState.isTauriValue = false
      warnSpy.mockRestore()
    }
  })
})
