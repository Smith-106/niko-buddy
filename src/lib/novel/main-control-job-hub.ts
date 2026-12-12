// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 主控总管家纯内存长时作业桥（Wave 0）。
 *
 * 硬边界：
 * - 不落盘新建第二份状态文件（严守 `.novel/status.json` 唯一持久化真源）；
 * - 注册 `registerProjectResetCallback`：切换/关闭项目时立即中止全部在途作业并清空内存台账；
 * - 有界容量（最多保留 30 条记录，优先淘汰已完成旧记录），防长会话内存增长。
 */

import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { AppActiveView } from "@/types/app-config"

export type StewardJobKind =
  | "book_optimization"
  | "book_analysis"
  | "story_simulation"
  | "snapshot_scan"

export type StewardJobStatus = "running" | "done" | "error" | "cancelled"

export interface StewardJobRecord {
  id: string
  kind: StewardJobKind
  projectPath: string
  title: string
  targetView?: AppActiveView
  status: StewardJobStatus
  startedAt: number
  updatedAt: number
  finishedAt?: number
  progressCurrent: number
  progressTotal: number
  progressLabel: string
  summary?: string
  error?: string
  result?: unknown
}

export interface StewardJobProgressPatch {
  progressCurrent?: number
  progressTotal?: number
  progressLabel?: string
  summary?: string
}

export interface StartStewardJobInput {
  kind: StewardJobKind
  projectPath: string
  title: string
  targetView?: AppActiveView
  progressTotal?: number
  progressLabel?: string
  run: (ctx: {
    jobId: string
    signal: AbortSignal
    updateProgress: (patch: StewardJobProgressPatch) => void
  }) => Promise<{ summary: string; result?: unknown }>
}

const MAX_STORED_JOBS = 30

interface InternalStewardJob {
  record: StewardJobRecord
  controller: AbortController
}

const jobs = new Map<string, InternalStewardJob>()
const listeners = new Set<() => void>()
let seq = 0

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch (err) {
      logger.warn("steward-job-hub", "UI 订阅回调异常", { error: toErrorMessage(err) })
    }
  }
}

function cloneRecord(record: StewardJobRecord): StewardJobRecord {
  return { ...record }
}

function pruneOverflowJobs(): void {
  if (jobs.size <= MAX_STORED_JOBS) return
  const removable = Array.from(jobs.values())
    .filter((entry) => entry.record.status !== "running")
    .sort((a, b) => a.record.updatedAt - b.record.updatedAt)
  for (const entry of removable) {
    if (jobs.size <= MAX_STORED_JOBS) break
    jobs.delete(entry.record.id)
  }
}

function sameProject(a: string, b: string): boolean {
  return normalizePath(a) === normalizePath(b)
}

/** 启动一条主控后台长时作业并立即返回初始快照。 */
export function startStewardJob(input: StartStewardJobInput): StewardJobRecord {
  seq += 1
  const now = Date.now()
  const id = `steward-job-${now}-${seq}`
  const controller = new AbortController()
  const record: StewardJobRecord = {
    id,
    kind: input.kind,
    projectPath: input.projectPath,
    title: input.title,
    ...(input.targetView ? { targetView: input.targetView } : {}),
    status: "running",
    startedAt: now,
    updatedAt: now,
    progressCurrent: 0,
    progressTotal: Math.max(0, Math.floor(input.progressTotal ?? 0)),
    progressLabel: input.progressLabel ?? "已启动",
  }
  const entry: InternalStewardJob = { record, controller }
  jobs.set(id, entry)
  pruneOverflowJobs()
  notifyListeners()

  const updateProgress = (patch: StewardJobProgressPatch) => {
    if (entry.record.status !== "running") return
    const ts = Date.now()
    entry.record = {
      ...entry.record,
      ...(patch.progressCurrent !== undefined ? { progressCurrent: patch.progressCurrent } : {}),
      ...(patch.progressTotal !== undefined ? { progressTotal: patch.progressTotal } : {}),
      ...(patch.progressLabel !== undefined ? { progressLabel: patch.progressLabel } : {}),
      ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
      updatedAt: ts,
    }
    notifyListeners()
  }

  void Promise.resolve()
    .then(() => input.run({ jobId: id, signal: controller.signal, updateProgress }))
    .then((outcome) => {
      if (entry.record.status !== "running") return
      const finishedAt = Date.now()
      if (controller.signal.aborted) {
        entry.record = {
          ...entry.record,
          status: "cancelled",
          progressLabel: "已取消",
          updatedAt: finishedAt,
          finishedAt,
        }
      } else {
        entry.record = {
          ...entry.record,
          status: "done",
          progressCurrent:
            entry.record.progressTotal > 0 ? entry.record.progressTotal : entry.record.progressCurrent,
          progressLabel: "已完成",
          summary: outcome.summary,
          result: outcome.result,
          updatedAt: finishedAt,
          finishedAt,
        }
      }
      notifyListeners()
    })
    .catch((err) => {
      logger.warn("steward-job-hub", "后台作业执行失败", {
        jobId: id,
        kind: input.kind,
        error: toErrorMessage(err),
      })
      if (entry.record.status !== "running") return
      const finishedAt = Date.now()
      if (controller.signal.aborted) {
        entry.record = {
          ...entry.record,
          status: "cancelled",
          progressLabel: "已取消",
          updatedAt: finishedAt,
          finishedAt,
        }
      } else {
        entry.record = {
          ...entry.record,
          status: "error",
          progressLabel: "执行失败",
          error: toErrorMessage(err),
          updatedAt: finishedAt,
          finishedAt,
        }
      }
      notifyListeners()
    })

  return cloneRecord(record)
}

/** 按 jobId 查询作业快照。 */
export function getStewardJob(jobId: string): StewardJobRecord | null {
  const entry = jobs.get(jobId)
  return entry ? cloneRecord(entry.record) : null
}

/** 列出当前作业（按最新更新时间倒序；可按 projectPath 过滤）。 */
export function listStewardJobs(projectPath?: string): StewardJobRecord[] {
  const result: StewardJobRecord[] = []
  for (const entry of jobs.values()) {
    if (projectPath && !sameProject(entry.record.projectPath, projectPath)) continue
    result.push(cloneRecord(entry.record))
  }
  return result.sort((a, b) => b.updatedAt - a.updatedAt)
}

/** 取消单条运行中的后台作业。 */
export function cancelStewardJob(jobId: string): StewardJobRecord | null {
  const entry = jobs.get(jobId)
  if (!entry) return null
  if (entry.record.status === "running") {
    const now = Date.now()
    entry.controller.abort()
    entry.record = {
      ...entry.record,
      status: "cancelled",
      progressLabel: "已取消",
      updatedAt: now,
      finishedAt: now,
    }
    notifyListeners()
  }
  return cloneRecord(entry.record)
}

/** 中止并清空全部或指定项目的后台作业。 */
export function resetStewardJobs(projectPath?: string): void {
  let changed = false
  for (const [id, entry] of jobs.entries()) {
    if (projectPath && !sameProject(entry.record.projectPath, projectPath)) continue
    if (entry.record.status === "running") {
      entry.controller.abort()
    }
    jobs.delete(id)
    changed = true
  }
  if (changed) notifyListeners()
}

/** 订阅后台作业状态变化（返回退订函数）。 */
export function subscribeStewardJobs(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

registerProjectResetCallback("novel:main-control-steward-jobs", () => {
  resetStewardJobs()
})
