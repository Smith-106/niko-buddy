// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

const fsState = vi.hoisted(() => ({
  fileMap: new Map<string, string>(),
  readFile: vi.fn<(path: string) => Promise<string>>(),
  writeFileAtomic: vi.fn<(path: string, content: string) => Promise<void>>(),
  writeFilesAtomic: vi.fn<
    (files: Array<[string, string]>, expectedContents?: Array<string | null>) => Promise<void>
  >(),
  createDirectory: vi.fn<(path: string) => Promise<void>>(async () => {}),
  deleteFile: vi.fn<(path: string) => Promise<void>>(async () => {}),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: (path: string) => fsState.readFile(path),
    writeFileAtomic: (path: string, content: string) => fsState.writeFileAtomic(path, content),
    writeFilesAtomic: (files: Array<[string, string]>, expectedContents?: Array<string | null>) =>
      fsState.writeFilesAtomic(files, expectedContents),
    createDirectory: (path: string) => fsState.createDirectory(path),
    deleteFile: (path: string) => fsState.deleteFile(path),
  }
})

import { createEmptyDecisionGate, type DeepChapterDecisionGates } from "./chapter/deep-chapter-decision-gates"
import {
  MAX_STATUS_CAS_RETRIES,
  appendStageMetric,
  isStatusCasConflictError,
  loadNovelSessionStatus,
  mergeConcurrentStatusUpdates,
  mergeNovelSessionStatusAtomically,
  novelSessionStatusPath,
  recordArcSettlement,
  saveNovelSessionStatus,
  syncExternalDraftToSessionStatus,
  updateNovelSessionStatus,
  type NovelSessionStatus,
} from "./novel-session-status"

const PROJECT_PATH = "E:/NovelSubagentMerge"
const STATUS_PATH = novelSessionStatusPath(PROJECT_PATH)

function installCasFsMock(): void {
  fsState.fileMap.clear()
  fsState.readFile.mockReset()
  fsState.writeFileAtomic.mockReset()
  fsState.writeFilesAtomic.mockReset()

  fsState.readFile.mockImplementation(async (path: string) => {
    const raw = fsState.fileMap.get(path)
    if (raw === undefined) {
      throw new Error(`ENOENT: ${path}`)
    }
    return raw
  })

  fsState.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
    fsState.fileMap.set(path, content)
  })

  fsState.writeFilesAtomic.mockImplementation(
    async (files: Array<[string, string]>, expectedContents?: Array<string | null>) => {
      if (expectedContents) {
        for (let i = 0; i < files.length; i += 1) {
          const [path] = files[i]!
          const expected = expectedContents[i]
          const actual = fsState.fileMap.get(path) ?? null
          if (expected !== undefined && expected !== actual) {
            throw new Error(`Batch target '${path}' changed before staging; left untouched`)
          }
        }
      }
      for (const [path, content] of files) {
        fsState.fileMap.set(path, content)
      }
    },
  )
}

const DEFAULT_GATES: DeepChapterDecisionGates = {
  consistency: createEmptyDecisionGate(),
  anti_ai: createEmptyDecisionGate(),
  quality: createEmptyDecisionGate(),
  overall: "pending",
}

function makeBaseStatus(overrides: Partial<NovelSessionStatus> = {}): NovelSessionStatus {
  return {
    schema_version: "1",
    session_id: "sess-base",
    source: "deep_chapter_generation",
    created_at: "2026-12-17T00:00:00.000Z",
    updated_at: "2026-12-17T00:00:00.000Z",
    status: "running",
    active_step_index: 0,
    current_task: {
      task_id: "task-base",
      conversation_id: "conv-base",
      user_request: "multi-subagent parallel run",
      chapter_number: 1,
      checkpoint_stage: "started",
      status: "running",
    },
    draft: {
      draft_id: "conv-base",
      file_path: `${PROJECT_PATH}/.novel/drafts/conv-base.json`,
      draft_status: "pending",
      updated_at: "2026-12-17T00:00:00.000Z",
    },
    decision_gates: DEFAULT_GATES,
    evidence_refs: [],
    ...overrides,
  }
}

describe("novel-session-status multi-Subagent atomic convergence", () => {
  beforeEach(() => {
    installCasFsMock()
  })

  it("recognizes Rust CAS conflict errors accurately", () => {
    expect(
      isStatusCasConflictError(
        new Error("Batch target 'E:/Novel/.novel/status.json' changed before staging; left untouched"),
      ),
    ).toBe(true)
    expect(isStatusCasConflictError(new Error("STATUS_CAS_CONFLICT: stale revision"))).toBe(true)
    expect(isStatusCasConflictError(new Error("ENOSPC: disk full"))).toBe(false)
  })

  it("deterministically 3-way merges disjoint drafts, terminal draft states, monotonic revisions, metrics, arcs, and pending_rewrites", () => {
    const base = makeBaseStatus({
      external_draft_states: {
        "draft-shared": {
          draft_id: "draft-shared",
          file_path: `${PROJECT_PATH}/.qm-drafts/draft-shared.md`,
          chapter_name: "第1章",
          chapter_number: 1,
          target_key: "ch:1",
          draft_status: "ready",
          decision_gates: DEFAULT_GATES,
          revision_round: 1,
          updated_at: "2026-12-17T00:01:00.000Z",
        },
      },
      external_draft_revisions: { "ch:1": 1 },
      pending_rewrites: [1, 2],
      evidence_refs: ["ref:base"],
    })

    const local: NovelSessionStatus = {
      ...base,
      updated_at: "2026-12-17T00:02:00.000Z",
      external_draft_states: {
        ...base.external_draft_states,
        "draft-shared": {
          ...base.external_draft_states!["draft-shared"]!,
          draft_status: "ready",
          updated_at: "2026-12-17T00:02:00.000Z",
        },
        "draft-sub-a": {
          draft_id: "draft-sub-a",
          file_path: `${PROJECT_PATH}/.qm-drafts/draft-sub-a.md`,
          chapter_name: "第2章",
          chapter_number: 2,
          target_key: "ch:2",
          draft_status: "ready",
          decision_gates: DEFAULT_GATES,
          revision_round: 2,
          updated_at: "2026-12-17T00:02:00.000Z",
        },
      },
      external_draft_revisions: { "ch:1": 2, "ch:2": 2 },
      stage_metrics: [{ stage: "write_llm", chapterId: "ch:2", tokenCost: 120, timestamp: "2026-12-17T00:02:00.000Z" }],
      arc_settlement_completed: {
        "arc-1": { arc_review: true, arc_summary: false, volume_summary: false, updated_at: "2026-12-17T00:02:00.000Z" },
      },
      pending_rewrites: [2, 4], // removed 1, added 4
      evidence_refs: ["ref:base", "ref:sub-a"],
    }

    const latest: NovelSessionStatus = {
      ...base,
      updated_at: "2026-12-17T00:02:30.000Z",
      external_draft_states: {
        ...base.external_draft_states,
        "draft-shared": {
          ...base.external_draft_states!["draft-shared"]!,
          draft_status: "accepted",
          accepted_at: "2026-12-17T00:02:10.000Z",
          updated_at: "2026-12-17T00:02:10.000Z",
        },
        "draft-sub-b": {
          draft_id: "draft-sub-b",
          file_path: `${PROJECT_PATH}/.qm-drafts/draft-sub-b.md`,
          chapter_name: "第3章",
          chapter_number: 3,
          target_key: "ch:3",
          draft_status: "ready",
          decision_gates: DEFAULT_GATES,
          revision_round: 3,
          updated_at: "2026-12-17T00:02:30.000Z",
        },
      },
      external_draft_revisions: { "ch:1": 4, "ch:3": 3 },
      stage_metrics: [{ stage: "review_llm", chapterId: "ch:3", tokenCost: 80, timestamp: "2026-12-17T00:02:30.000Z" }],
      arc_settlement_completed: {
        "arc-1": { arc_review: false, arc_summary: true, volume_summary: false, updated_at: "2026-12-17T00:02:30.000Z" },
      },
      pending_rewrites: [1, 2, 5], // sibling added 5
      evidence_refs: ["ref:base", "ref:sub-b"],
    }

    const merged = mergeConcurrentStatusUpdates(base, local, latest)
    expect(merged.external_draft_states?.["draft-shared"]?.draft_status).toBe("accepted")
    expect(merged.external_draft_states?.["draft-sub-a"]?.target_key).toBe("ch:2")
    expect(merged.external_draft_states?.["draft-sub-b"]?.target_key).toBe("ch:3")
    expect(merged.external_draft_revisions).toEqual({ "ch:1": 4, "ch:2": 2, "ch:3": 3 })
    expect(merged.stage_metrics).toHaveLength(2)
    expect(merged.arc_settlement_completed?.["arc-1"]).toMatchObject({
      arc_review: true,
      arc_summary: true,
      volume_summary: false,
    })
    expect(merged.pending_rewrites).toEqual([2, 4, 5])
    expect(merged.evidence_refs).toEqual(expect.arrayContaining(["ref:base", "ref:sub-a", "ref:sub-b"]))
  })

  it("converges 8 parallel in-process Subagent writers with zero lost drafts, metrics, or arc settlements", async () => {
    await saveNovelSessionStatus(PROJECT_PATH, makeBaseStatus())

    await Promise.all([
      ...Array.from({ length: 4 }, (_, idx) => {
        const ch = idx + 1
        return syncExternalDraftToSessionStatus({
          projectPath: PROJECT_PATH,
          draftId: `draft-ch-${ch}`,
          draftPath: `${PROJECT_PATH}/.qm-drafts/draft-ch-${ch}.md`,
          chapterName: `第${ch}章`,
          chapterNumber: ch,
          targetKey: `ch:${ch}`,
          revisionRound: ch,
          sourceConversationId: `acp:writer-${ch}`,
        })
      }),
      ...Array.from({ length: 3 }, (_, idx) =>
        appendStageMetric(PROJECT_PATH, {
          stage: "write_llm",
          chapterId: `ch:${idx + 1}`,
          tokenCost: 100 + idx,
          timestamp: `2026-12-17T00:05:0${idx}.000Z`,
        }),
      ),
      recordArcSettlement({
        projectPath: PROJECT_PATH,
        settlementKey: "arc-1",
        arcReview: true,
      }),
    ])

    const finalStatus = await loadNovelSessionStatus(PROJECT_PATH)
    expect(finalStatus).not.toBeNull()
    expect(Object.keys(finalStatus!.external_draft_states ?? {}).sort()).toEqual([
      "draft-ch-1",
      "draft-ch-2",
      "draft-ch-3",
      "draft-ch-4",
    ])
    expect(finalStatus!.external_draft_revisions).toEqual({
      "ch:1": 1,
      "ch:2": 2,
      "ch:3": 3,
      "ch:4": 4,
    })
    expect(finalStatus!.stage_metrics).toHaveLength(3)
    expect(finalStatus!.arc_settlement_completed?.["arc-1"]?.arc_review).toBe(true)
  })

  it("retries and converges on simulated cross-process Rust CAS conflict without losing sibling Subagent writes", async () => {
    await saveNovelSessionStatus(PROJECT_PATH, makeBaseStatus())

    let injectedConflict = false
    const originalWriteFiles = fsState.writeFilesAtomic.getMockImplementation()!
    fsState.writeFilesAtomic.mockImplementation(async (files, expectedContents) => {
      if (!injectedConflict && files.some(([p]) => p === STATUS_PATH)) {
        injectedConflict = true
        // Simulate external Subagent B committing to disk between Subagent A's read and CAS commit
        const onDisk = JSON.parse(fsState.fileMap.get(STATUS_PATH)!) as NovelSessionStatus
        const externalB: NovelSessionStatus = {
          ...onDisk,
          updated_at: "2026-12-17T00:10:00.000Z",
          external_draft_states: {
            ...(onDisk.external_draft_states ?? {}),
            "draft-external-b": {
              draft_id: "draft-external-b",
              file_path: `${PROJECT_PATH}/.qm-drafts/draft-external-b.md`,
              chapter_name: "第9章",
              chapter_number: 9,
              target_key: "ch:9",
              draft_status: "ready",
              decision_gates: DEFAULT_GATES,
              revision_round: 2,
              updated_at: "2026-12-17T00:10:00.000Z",
            },
          },
          external_draft_revisions: {
            ...(onDisk.external_draft_revisions ?? {}),
            "ch:9": 2,
          },
        }
        fsState.fileMap.set(STATUS_PATH, `${JSON.stringify(externalB, null, 2)}\n`)
      }
      return originalWriteFiles(files, expectedContents)
    })

    const updated = await syncExternalDraftToSessionStatus({
      projectPath: PROJECT_PATH,
      draftId: "draft-local-a",
      draftPath: `${PROJECT_PATH}/.qm-drafts/draft-local-a.md`,
      chapterName: "第8章",
      chapterNumber: 8,
      targetKey: "ch:8",
      revisionRound: 1,
      sourceConversationId: "acp:writer-a",
    })

    expect(injectedConflict).toBe(true)
    expect(updated?.external_draft_states?.["draft-local-a"]?.target_key).toBe("ch:8")
    expect(updated?.external_draft_states?.["draft-external-b"]?.target_key).toBe("ch:9")
    expect(updated?.external_draft_revisions).toEqual({ "ch:8": 1, "ch:9": 2 })
  })

  it("fails closed with STATUS_CAS_CONFLICT_EXHAUSTED when CAS conflicts persist beyond MAX_STATUS_CAS_RETRIES", async () => {
    await saveNovelSessionStatus(PROJECT_PATH, makeBaseStatus())

    let attempts = 0
    fsState.writeFilesAtomic.mockImplementation(async () => {
      attempts += 1
      throw new Error(`Batch target '${STATUS_PATH}' changed before staging; left untouched`)
    })

    await expect(
      updateNovelSessionStatus(PROJECT_PATH, (current) => ({
        ...current!,
        updated_at: new Date().toISOString(),
      })),
    ).rejects.toThrow(/STATUS_CAS_CONFLICT_EXHAUSTED/)
    expect(attempts).toBe(MAX_STATUS_CAS_RETRIES + 1)
  })

  it("converges stale snapshot writes atomically via mergeNovelSessionStatusAtomically", async () => {
    const base = makeBaseStatus()
    await saveNovelSessionStatus(PROJECT_PATH, base)

    // Sibling B updates disk after A took `base` snapshot
    await syncExternalDraftToSessionStatus({
      projectPath: PROJECT_PATH,
      draftId: "draft-b",
      draftPath: `${PROJECT_PATH}/.qm-drafts/draft-b.md`,
      chapterName: "第2章",
      chapterNumber: 2,
      targetKey: "ch:2",
      revisionRound: 2,
      sourceConversationId: "acp:b",
    })

    const localFromStaleBase: NovelSessionStatus = {
      ...base,
      updated_at: "2026-12-17T00:15:00.000Z",
      external_draft_states: {
        "draft-a": {
          draft_id: "draft-a",
          file_path: `${PROJECT_PATH}/.qm-drafts/draft-a.md`,
          chapter_name: "第1章",
          chapter_number: 1,
          target_key: "ch:1",
          draft_status: "ready",
          decision_gates: DEFAULT_GATES,
          revision_round: 1,
          updated_at: "2026-12-17T00:15:00.000Z",
        },
      },
      external_draft_revisions: { "ch:1": 1 },
    }

    const converged = await mergeNovelSessionStatusAtomically(PROJECT_PATH, base, localFromStaleBase)
    expect(converged.external_draft_states?.["draft-a"]?.target_key).toBe("ch:1")
    expect(converged.external_draft_states?.["draft-b"]?.target_key).toBe("ch:2")
    expect(converged.external_draft_revisions).toEqual({ "ch:1": 1, "ch:2": 2 })
  })
})
