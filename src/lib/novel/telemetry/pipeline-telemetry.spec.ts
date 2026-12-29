// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  MAX_PIPELINE_TELEMETRY_EVENTS,
  pipelineTelemetryFilePath,
  queryPipelineTelemetry,
  recordPipelineTelemetryEvent,
} from "./pipeline-telemetry"

const memFs = vi.hoisted(() => new Map<string, string>())
const mockReadFile = vi.hoisted(() => vi.fn())
const mockWriteFileAtomic = vi.hoisted(() => vi.fn())
const mockCreateDirectory = vi.hoisted(() => vi.fn())

vi.mock("@/commands/fs", () => ({
  readFile: mockReadFile,
  writeFileAtomic: mockWriteFileAtomic,
  createDirectory: mockCreateDirectory,
}))

const PROJECT_PATH = "/books/test-telemetry"

describe("pipeline-telemetry", () => {
  beforeEach(() => {
    memFs.clear()
    mockReadFile.mockReset()
    mockWriteFileAtomic.mockReset()
    mockCreateDirectory.mockReset()

    mockReadFile.mockImplementation(async (path: string) => {
      const content = memFs.get(path)
      if (content === undefined) {
        throw new Error(`ENOENT: no such file ${path}`)
      }
      return content
    })
    mockWriteFileAtomic.mockImplementation(async (path: string, content: string) => {
      memFs.set(path, content)
    })
    mockCreateDirectory.mockResolvedValue(undefined)
  })

  it("无遥测文件时返回全零空聚合报告", async () => {
    const report = await queryPipelineTelemetry(PROJECT_PATH)
    expect(report.totalEvents).toBe(0)
    expect(report.totalChaptersTracked).toBe(0)
    expect(report.firstPassRate).toBe(0)
    expect(report.avgReworkRounds).toBe(0)
    expect(report.topBlockingGates).toEqual([])
    expect(report.stageDurationDistribution).toEqual({})
    expect(report.recentEvents).toEqual([])
  })

  it("准确计算首过率、平均返工轮次、TOP 阻塞门控与分阶段耗时分布（p50/p90/avg/max）", async () => {
    // 第 1 章：一次通过（0 返工）
    await recordPipelineTelemetryEvent(PROJECT_PATH, {
      chapterNumber: 1,
      stage: "draft",
      outcome: "pass",
      durationMs: 1200,
      reworkRound: 1,
      actor: "writer",
    })
    await recordPipelineTelemetryEvent(PROJECT_PATH, {
      chapterNumber: 1,
      stage: "gate",
      outcome: "pass",
      durationMs: 40,
      reworkRound: 1,
    })
    await recordPipelineTelemetryEvent(PROJECT_PATH, {
      chapterNumber: 1,
      stage: "commit",
      outcome: "pass",
      durationMs: 200,
      reworkRound: 1,
    })

    // 第 2 章：门控阻塞 1 次 -> patch 返工 -> 通过（1 轮返工）
    await recordPipelineTelemetryEvent(PROJECT_PATH, {
      chapterNumber: 2,
      stage: "gate",
      outcome: "fail",
      durationMs: 80,
      blockingGates: ["anti_ai", "secrecy_lock"],
      reworkRound: 1,
    })
    await recordPipelineTelemetryEvent(PROJECT_PATH, {
      chapterNumber: 2,
      stage: "patch",
      outcome: "rework",
      durationMs: 600,
      reworkRound: 2,
    })
    await recordPipelineTelemetryEvent(PROJECT_PATH, {
      chapterNumber: 2,
      stage: "gate",
      outcome: "pass",
      durationMs: 60,
      reworkRound: 2,
    })

    // 第 3 章：门控阻塞 2 次（2 轮返工）
    await recordPipelineTelemetryEvent(PROJECT_PATH, {
      chapterNumber: 3,
      stage: "gate",
      outcome: "fail",
      durationMs: 120,
      blockingGates: ["anti_ai"],
      reworkRound: 1,
    })
    await recordPipelineTelemetryEvent(PROJECT_PATH, {
      chapterNumber: 3,
      stage: "blind_review",
      outcome: "fail",
      durationMs: 900,
      blockingGates: ["l9_pacing", "anti_ai"],
      reworkRound: 2,
    })
    await recordPipelineTelemetryEvent(PROJECT_PATH, {
      chapterNumber: 3,
      stage: "commit",
      outcome: "pass",
      durationMs: 300,
      reworkRound: 3,
    })

    const report = await queryPipelineTelemetry(PROJECT_PATH)
    expect(report.totalEvents).toBe(9)
    expect(report.totalChaptersTracked).toBe(3)
    // 仅第 1 章首过 -> 1/3 = 0.3333
    expect(report.firstPassRate).toBeCloseTo(1 / 3, 4)
    // 返工轮次：Ch1=0, Ch2=1, Ch3=2 -> 平均 1.0
    expect(report.avgReworkRounds).toBe(1)

    // TOP 阻塞门控：anti_ai(3), l9_pacing(1), secrecy_lock(1)，总命中 5
    expect(report.topBlockingGates).toEqual([
      { gate: "anti_ai", count: 3, share: 0.6 },
      { gate: "l9_pacing", count: 1, share: 0.2 },
      { gate: "secrecy_lock", count: 1, share: 0.2 },
    ])

    // gate 样本 [40, 60, 80, 120] -> p50=60, p90=120, avg=75, max=120
    expect(report.stageDurationDistribution.gate).toEqual({
      count: 4,
      p50: 60,
      p90: 120,
      avg: 75,
      max: 120,
    })
    expect(report.stageDurationDistribution.commit).toEqual({
      count: 2,
      p50: 200,
      p90: 300,
      avg: 250,
      max: 300,
    })

    // 章节范围与滑窗过滤
    const rangeReport = await queryPipelineTelemetry(PROJECT_PATH, {
      fromChapter: 2,
      toChapter: 3,
    })
    expect(rangeReport.totalChaptersTracked).toBe(2)
    expect(rangeReport.firstPassRate).toBe(0)

    const last1Report = await queryPipelineTelemetry(PROJECT_PATH, {
      lastNChapters: 1,
    })
    expect(last1Report.totalChaptersTracked).toBe(1)
    expect(last1Report.recentEvents.every((e) => e.chapterNumber === 3)).toBe(true)
  })

  it("强制执行 500 条环形缓冲上限，保持 .novel/ 轻量", async () => {
    // 预写入 499 条历史事件，再连续追加 5 条验证裁剪至 500
    const initialEvents = Array.from({ length: MAX_PIPELINE_TELEMETRY_EVENTS - 1 }, (_, i) => ({
      id: `pt-${i + 1}`,
      chapterNumber: Math.floor(i / 5) + 1,
      stage: "gate",
      outcome: "pass",
      durationMs: 50,
      blockingGates: [],
      reworkRound: 1,
      timestamp: "2026-12-29T00:00:00.000Z",
    }))
    memFs.set(
      pipelineTelemetryFilePath(PROJECT_PATH),
      JSON.stringify({
        schemaVersion: 1,
        maxEvents: MAX_PIPELINE_TELEMETRY_EVENTS,
        totalRecorded: initialEvents.length,
        events: initialEvents,
        updatedAt: "2026-12-29T00:00:00.000Z",
      }),
    )

    let lastResult = await recordPipelineTelemetryEvent(PROJECT_PATH, {
      chapterNumber: 120,
      stage: "commit",
      outcome: "pass",
      durationMs: 100,
    })
    for (let i = 1; i <= 4; i += 1) {
      lastResult = await recordPipelineTelemetryEvent(PROJECT_PATH, {
        chapterNumber: 120 + i,
        stage: "commit",
        outcome: "pass",
        durationMs: 100 + i,
      })
    }

    expect(lastResult.totalStored).toBe(MAX_PIPELINE_TELEMETRY_EVENTS)
    expect(lastResult.totalRecorded).toBe(MAX_PIPELINE_TELEMETRY_EVENTS + 4)

    const stored = JSON.parse(memFs.get(pipelineTelemetryFilePath(PROJECT_PATH))!) as {
      events: Array<{ id: string }>
    }
    expect(stored.events).toHaveLength(MAX_PIPELINE_TELEMETRY_EVENTS)
    expect(stored.events[0]?.id).toBe("pt-5")
    expect(stored.events[stored.events.length - 1]?.id).toBe(`pt-${MAX_PIPELINE_TELEMETRY_EVENTS + 4}`)
  })

  it("损坏文件 fail-closed 抛错，非法输入参数被拒绝", async () => {
    await expect(
      recordPipelineTelemetryEvent(PROJECT_PATH, {
        chapterNumber: 0,
        stage: "draft",
        outcome: "pass",
      }),
    ).rejects.toThrow(/Invalid chapterNumber/)

    memFs.set(pipelineTelemetryFilePath(PROJECT_PATH), "not-valid-json")
    mockWriteFileAtomic.mockClear()
    await expect(queryPipelineTelemetry(PROJECT_PATH)).rejects.toThrow(/Corrupt/)
    await expect(
      recordPipelineTelemetryEvent(PROJECT_PATH, {
        chapterNumber: 1,
        stage: "draft",
        outcome: "pass",
      }),
    ).rejects.toThrow(/Corrupt/)
    expect(mockWriteFileAtomic).not.toHaveBeenCalled()
  })
})
