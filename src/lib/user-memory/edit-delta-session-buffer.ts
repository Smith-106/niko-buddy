// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Edit-Delta 纯内存会话候选缓冲器（#190.1）。
 *
 * - 按 `projectPath` 严格隔离，零新增 `.novel/*.json` 持久化文件；
 * - 切书时支持按项目清空隔离，绝不触碰 `post-accept-readonly-hook.ts` 或 `canon` chunk；
 * - 仅在内存中记录单章编辑增量并聚合 `>= 3` 次候选，绝不自动写入磁盘。
 */

import {
  aggregateEditDeltaCandidates,
  extractChapterEditDeltas,
  type ChapterEditDelta,
  type EditDeltaCandidate,
} from "./edit-delta-miner"

interface ProjectEditDeltaBuffer {
  deltasByChapter: Map<string, ChapterEditDelta>
  dismissedIds: Set<string>
  acceptedIds: Set<string>
}

const MAX_PROJECTS = 8
const MAX_CHAPTERS_PER_PROJECT = 120

const projectBuffers = new Map<string, ProjectEditDeltaBuffer>()
const listeners = new Set<() => void>()

function normalizeProjectKey(projectPath: string): string {
  return projectPath.trim().replace(/\\/g, "/").replace(/\/+$/, "")
}

function getOrCreateBuffer(projectKey: string): ProjectEditDeltaBuffer {
  let buffer = projectBuffers.get(projectKey)
  if (buffer) {
    // 刷新 LRU 顺序
    projectBuffers.delete(projectKey)
    projectBuffers.set(projectKey, buffer)
    return buffer
  }
  buffer = {
    deltasByChapter: new Map<string, ChapterEditDelta>(),
    dismissedIds: new Set<string>(),
    acceptedIds: new Set<string>(),
  }
  projectBuffers.set(projectKey, buffer)
  while (projectBuffers.size > MAX_PROJECTS) {
    const oldestKey = projectBuffers.keys().next().value
    if (oldestKey === undefined) break
    projectBuffers.delete(oldestKey)
  }
  return buffer
}

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch (err) {
      console.warn("[edit-delta-session-buffer] listener threw error:", err)
    }
  }
}

function mergeChapterEditDeltas(
  prev: ChapterEditDelta | undefined,
  next: ChapterEditDelta,
): ChapterEditDelta {
  if (!prev) return next

  const deletedSet = new Set<string>([...prev.deletedPhrases, ...next.deletedPhrases])
  const pairMap = new Map<string, { readonly from: string; readonly to: string }>()
  for (const pair of prev.replacementPairs) {
    pairMap.set(`${pair.from}->${pair.to}`, pair)
  }
  for (const pair of next.replacementPairs) {
    pairMap.set(`${pair.from}->${pair.to}`, pair)
  }

  return {
    chapterKey: next.chapterKey,
    deletedPhrases: [...deletedSet].sort(),
    replacementPairs: [...pairMap.values()].sort((a, b) =>
      `${a.from}->${a.to}`.localeCompare(`${b.from}->${b.to}`),
    ),
    sentenceLengthDelta: next.sentenceLengthDelta ?? prev.sentenceLengthDelta,
  }
}

/**
 * 在内存中记录某项目单章的修订前→后差异，并返回当前待审候选列表。
 * 同章多次保存时增量合并已挖掘模式，避免二次 Ctrl+S 清零前次挖掘；不执行任何磁盘写入。
 */
export function recordSessionEditDelta(
  projectPath: string,
  chapterKey: string,
  beforeText: string,
  afterText: string,
): EditDeltaCandidate[] {
  const projectKey = normalizeProjectKey(projectPath)
  const normalizedChapter = chapterKey.trim()
  if (!projectKey || !normalizedChapter) {
    return []
  }

  const delta = extractChapterEditDeltas(beforeText, afterText, normalizedChapter)
  const buffer = getOrCreateBuffer(projectKey)
  const merged = mergeChapterEditDeltas(buffer.deltasByChapter.get(normalizedChapter), delta)
  buffer.deltasByChapter.delete(normalizedChapter)
  buffer.deltasByChapter.set(normalizedChapter, merged)
  while (buffer.deltasByChapter.size > MAX_CHAPTERS_PER_PROJECT) {
    const oldestChapter = buffer.deltasByChapter.keys().next().value
    if (oldestChapter === undefined) break
    buffer.deltasByChapter.delete(oldestChapter)
  }
  notifyListeners()
  return getPendingEditDeltaCandidates(projectPath)
}

/**
 * 读取某项目当前待审（跨章 >= 3 次、未被忽略且未被采纳）的偏好候选列表。
 */
export function getPendingEditDeltaCandidates(projectPath: string): EditDeltaCandidate[] {
  const projectKey = normalizeProjectKey(projectPath)
  if (!projectKey) return []

  const buffer = projectBuffers.get(projectKey)
  if (!buffer) return []

  const aggregated = aggregateEditDeltaCandidates([...buffer.deltasByChapter.values()])
  return aggregated.filter(
    (candidate) => !buffer.dismissedIds.has(candidate.id) && !buffer.acceptedIds.has(candidate.id),
  )
}

/**
 * 忽略某条候选（仅更新当前会话内存，不写入磁盘）。
 */
export function dismissEditDeltaCandidate(projectPath: string, candidateId: string): void {
  const projectKey = normalizeProjectKey(projectPath)
  const normalizedId = candidateId.trim()
  if (!projectKey || !normalizedId) return

  const buffer = getOrCreateBuffer(projectKey)
  buffer.dismissedIds.add(normalizedId)
  notifyListeners()
}

/**
 * 标记某条候选已显式采纳并移出待审队列（由显式落盘成功后调用）。
 */
export function markEditDeltaCandidateAccepted(projectPath: string, candidateId: string): void {
  const projectKey = normalizeProjectKey(projectPath)
  const normalizedId = candidateId.trim()
  if (!projectKey || !normalizedId) return

  const buffer = getOrCreateBuffer(projectKey)
  buffer.acceptedIds.add(normalizedId)
  notifyListeners()
}

/**
 * 清空指定项目或全部项目的内存候选缓冲（用于切书隔离与测试重置）。
 */
export function clearSessionEditDeltaBuffer(projectPath?: string): void {
  if (projectPath === undefined) {
    if (projectBuffers.size === 0) return
    projectBuffers.clear()
    notifyListeners()
    return
  }

  const projectKey = normalizeProjectKey(projectPath)
  if (!projectKey || !projectBuffers.has(projectKey)) return
  projectBuffers.delete(projectKey)
  notifyListeners()
}

/**
 * 订阅内存候选缓冲变化，返回取消订阅函数。
 */
export function subscribeEditDeltaBuffer(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
