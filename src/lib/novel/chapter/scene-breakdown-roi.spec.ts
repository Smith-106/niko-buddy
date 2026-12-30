import { beforeEach, describe, expect, it, vi } from "vitest"

// fs mocks — appendRewriteRateASample 经 loadCognitionState/saveCognitionState
// 写 cognition-state.json；appendStageMetric 经 loadNovelSessionStatus/
// saveNovelSessionStatus（writeVerifiedJson: writeFileAtomic + readFile 回读）
// 写 status.json stage_metrics。
//
// 用模块级 Map 模拟磁盘：writeFileAtomic 写入 Map，readFile 从 Map 读（支持
// writeVerifiedJson 写入后回读验证）。beforeEach 清空 Map 隔离 test。
const diskStore = new Map<string, string>()
const fsMocks = vi.hoisted(() => ({
  fileExists: vi.fn(async (path: string): Promise<boolean> => diskStore.has(path)),
  readFile: vi.fn(async (path: string): Promise<string> => {
    const content = diskStore.get(path)
    if (content === undefined) throw new Error(`ENOENT: ${path}`)
    return content
  }),
  writeFileAtomic: vi.fn(async (path: string, contents: string): Promise<void> => {
    diskStore.set(path, contents)
  }),
  writeFilesAtomic: vi.fn(async (files: Array<[string, string]>): Promise<void> => {
    for (const [p, c] of files) diskStore.set(p, c)
  }),
  createDirectory: vi.fn(async (_path: string): Promise<void> => {}),
  listDirectory: vi.fn(async (_path: string): Promise<any[]> => []),
  getFileModifiedTime: vi.fn(async (_path: string): Promise<number> => 0),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: fsMocks.readFile,
      fileExists: fsMocks.fileExists,
      writeFileAtomic: fsMocks.writeFileAtomic,
      writeFilesAtomic: fsMocks.writeFilesAtomic,
      createDirectory: fsMocks.createDirectory,
      listDirectory: fsMocks.listDirectory,
      getFileModifiedTime: fsMocks.getFileModifiedTime,
    
  }
})

import {
  appendStageMetric,
  loadNovelSessionStatus,
  novelSessionStatusPath,
  type NovelSessionStatus,
  type StageMetricEntry,
} from "../novel-session-status"

/** 构造最小合法 status.json（通过 loadNovelSessionStatus 校验）。 */
function minimalStatus(overrides: Partial<NovelSessionStatus> = {}): NovelSessionStatus {
  return {
    schema_version: "1",
    session_id: "sess-1",
    source: "deep_chapter_generation",
    created_at: "2026-07-10T00:00:00.000Z",
    updated_at: "2026-07-10T00:00:00.000Z",
    status: "running",
    active_step_index: null,
    current_task: {
      task_id: "task-1",
      conversation_id: "conv-1",
      user_request: "写第1章",
      chapter_number: 1,
      checkpoint_stage: "started",
      status: "running",
    },
    draft: {
      draft_id: "conv-1",
      file_path: "/P/.novel/drafts/conv-1.json",
      draft_status: "pending",
      updated_at: "2026-07-10T00:00:00.000Z",
    },
    decision_gates: {
      consistency: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
      anti_ai: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
      quality: { status: "pending", verdict: "pending", findings: [], repair_suggestions: [], retry_count: 0 },
      overall: "pending",
    },
    evidence_refs: [],
    ...overrides,
  }
}

/** 预置 status.json 到磁盘 store（loadNovelSessionStatus 可读到）。 */
function seedStatus(projectPath: string, status: NovelSessionStatus): void {
  const statusPath = novelSessionStatusPath(projectPath)
  diskStore.set(statusPath, JSON.stringify(status, null, 2))
}

describe("EPIC-002 / ADR-30 / TASK-013: scene-breakdown stage_metrics 验证", () => {
  beforeEach(() => {
    fsMocks.fileExists.mockReset()
    fsMocks.readFile.mockReset()
    fsMocks.writeFileAtomic.mockReset()
    fsMocks.createDirectory.mockReset()
    diskStore.clear()
    // 默认实现走 diskStore（模拟磁盘读写）。
    fsMocks.fileExists.mockImplementation(async (p) => diskStore.has(p))
    fsMocks.readFile.mockImplementation(async (p) => {
      const c = diskStore.get(p)
      if (c === undefined) throw new Error(`ENOENT: ${p}`)
      return c
    })
    fsMocks.writeFileAtomic.mockImplementation(async (p, c) => {
      diskStore.set(p, c)
    })
    fsMocks.createDirectory.mockImplementation(async () => {})
  })

  describe("appendStageMetric — 写 status.json stage_metrics（HARD-1 守恒）", () => {
    it("写入 status.json stage_metrics 条目（scene_breakdown 阶段指标齐全）", async () => {
      // 预置 status.json（loadNovelSessionStatus 校验通过）。
      const status = minimalStatus()
      seedStatus("/P", status)

      const entry: StageMetricEntry = {
        stage: "scene_breakdown",
        tokenCost: 1234,
        latencyMs: 5678,
        partial: false,
        chapterId: "5",
        timestamp: "2026-07-10T03:00:00.000Z",
      }
      await appendStageMetric("/P", entry)

      const loaded = await loadNovelSessionStatus("/P")
      expect(loaded).not.toBeNull()
      expect(loaded!.stage_metrics).toHaveLength(1)
      const metric = loaded!.stage_metrics![0]
      expect(metric.stage).toBe("scene_breakdown")
      expect(metric.tokenCost).toBe(1234)
      expect(metric.latencyMs).toBe(5678)
      expect(metric.partial).toBe(false)
      expect(metric.chapterId).toBe("5")
      expect(metric.timestamp).toBe("2026-07-10T03:00:00.000Z")
    })

    it("append 到现有 stage_metrics（不覆盖 evidence_refs/dimension_results）", async () => {
      const status = minimalStatus({
        evidence_refs: ["/P/.novel/drafts/d1.json"],
        stage_metrics: [
          { stage: "scene_breakdown", tokenCost: 100, latencyMs: 200, partial: false, chapterId: "4", timestamp: "2026-07-10T01:00:00.000Z" },
        ],
      })
      seedStatus("/P", status)

      await appendStageMetric("/P", {
        stage: "scene_breakdown",
        tokenCost: 200,
        latencyMs: 300,
        partial: true,
        chapterId: "5",
        timestamp: "2026-07-10T02:00:00.000Z",
      })

      const loaded = await loadNovelSessionStatus("/P")
      // evidence_refs 保留。
      expect(loaded!.evidence_refs).toEqual(["/P/.novel/drafts/d1.json"])
      // stage_metrics 追加。
      expect(loaded!.stage_metrics).toHaveLength(2)
      expect(loaded!.stage_metrics![1].partial).toBe(true)
    })

    it("partial=true 传播正确（S-444k partial→pause 路径溯源）", async () => {
      const status = minimalStatus()
      seedStatus("/P", status)

      await appendStageMetric("/P", {
        stage: "scene_breakdown",
        partial: true,
        chapterId: "3",
        timestamp: "2026-07-10T00:00:00Z",
      })

      const loaded = await loadNovelSessionStatus("/P")
      expect(loaded!.stage_metrics![0].partial).toBe(true)
    })

    it("no session → no-op（不创建 stub status.json，HARD-1 守恒）", async () => {
      // 无 status.json → loadNovelSessionStatus 返回 null → appendStageMetric 早返。
      // 不创建第二份真源文件（HARD-1）。
      fsMocks.fileExists.mockResolvedValue(false)

      await appendStageMetric("/P", {
        stage: "scene_breakdown",
        chapterId: "1",
        timestamp: "2026-07-10T00:00:00Z",
      })

      // 确认无 writeFileAtomic 调用（未创建 stub status.json）。
      expect(fsMocks.writeFileAtomic).not.toHaveBeenCalled()
    })

    it("is non-fatal — swallow errors without throwing", async () => {
      // status.json 存在但 readFile 抛错 → catch 吞掉。
      const status = minimalStatus()
      seedStatus("/P", status)
      // 让后续 readFile（loadNovelSessionStatus）抛错。
      fsMocks.readFile.mockReset()
      fsMocks.readFile.mockRejectedValue(new Error("disk gone"))

      // 不应 throw（阶段指标采集失败不阻断主链）。
      await expect(
        appendStageMetric("/P", {
          stage: "scene_breakdown",
          chapterId: "1",
          timestamp: "2026-07-10T00:00:00Z",
        }),
      ).resolves.toBeUndefined()
    })

    it("上限保护：stage_metrics 超过 1024 条时弹最旧", async () => {
      const status = minimalStatus({
        stage_metrics: Array.from({ length: 1024 }, (_, i) => ({
          stage: "scene_breakdown" as const,
          tokenCost: i,
          chapterId: String(i),
          timestamp: `2026-07-10T00:0${i % 10}:00.000Z`,
        })),
      })
      seedStatus("/P", status)

      await appendStageMetric("/P", {
        stage: "scene_breakdown",
        tokenCost: 9999,
        chapterId: "1024",
        timestamp: "2026-07-10T06:00:00.000Z",
      })

      const loaded = await loadNovelSessionStatus("/P")
      expect(loaded!.stage_metrics).toHaveLength(1024)
      expect(loaded!.stage_metrics![0].chapterId).toBe("1")
      expect(loaded!.stage_metrics![1023].chapterId).toBe("1024")
    })
  })
})
