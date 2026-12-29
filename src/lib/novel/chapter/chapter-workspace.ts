/**
 * R-inkos-5 (23-inkos-coverage roadmap P1): ChapterWorkspace — 章节原子快照工作区.
 *
 * 架构需求参考（独立洁净室设计实现，未复制上游源码）：reference/inkos「安全章节工作区（原子提交）」— 23 号覆盖审计
 * 三票 roadmap 完全一致，终裁 P1 后本 goal 落地。
 *
 * 定位：Draft-first 的历史维度增强——pending/ready 管当前草稿，工作区管理
 * 已提交快照栈（每次 accept 前可落一份快照），支持回滚取回与变更摘要。
 * 语义为「快照栈」而非 git（桌面单机零依赖纪律）：栈上限淘汰最旧快照，
 * 回滚 = 取回历史内容 + 不破坏栈（调用方决定是否以新快照记录回滚动作）。
 *
 * 持久化：createAtomicJsonStore（writeFileAtomic temp+fsync+rename 同契约）。
 * 内容安全：快照只存 preview（首 120 字）与 wordCount 于轻量摘要；
 * 全文 content 进栈供回滚取回（单项目本地文件，容量由 maxSnapshots 封顶）。
 */

import { normalizePath } from "@/lib/path-utils"
import { createAtomicJsonStore } from "../projection-store"
import { withProjectLock } from "../novel-locks"
import { countChapterBodyWords } from "@/lib/chapter-word-count"

/** 默认保留上限由 20 降至 5，消除四重冗余全文快照膨胀（#139.P2c）。 */
export const CHAPTER_WORKSPACE_MAX_SNAPSHOTS = 5
export const SNAPSHOT_PREVIEW_CHARS = 120

export interface ChapterSnapshot {
  chapter: number
  savedAt: string
  wordCount: number
  /** 首 120 字预览（审计/选择回滚点用）。 */
  preview: string
  /** 快照全文（回滚取回用）。 */
  content: string
}

export interface ChapterWorkspaceStore {
  snapshots: ChapterSnapshot[]
  lastUpdated: string
}

export function createEmptyChapterWorkspaceStore(): ChapterWorkspaceStore {
  return { snapshots: [], lastUpdated: new Date().toISOString() }
}

const workspaceStore = createAtomicJsonStore<ChapterWorkspaceStore>(
  "chapter-workspace.json",
  createEmptyChapterWorkspaceStore,
)

export async function saveChapterWorkspace(
  projectPath: string,
  store: ChapterWorkspaceStore,
): Promise<void> {
  await workspaceStore.save(projectPath, store)
}

export async function loadChapterWorkspace(
  projectPath: string,
): Promise<ChapterWorkspaceStore> {
  return workspaceStore.load(projectPath)
}

/**
 * 64 号实施接线（chapter-workspace 消费）：章节保存后以项目级工作区锁串行读-改-写追加快照。
 * 快照上限由 commitSnapshot 内部收缩；IO 错误向上抛出由调用方（如 formal-writeback）记 warn 隔离。
 */
export async function appendChapterWorkspaceSnapshot(
  projectPath: string,
  chapter: number,
  content: string,
): Promise<void> {
  const pp = normalizePath(projectPath)
  await withProjectLock(`chapter-workspace:${pp}`, async () => {
    const store = await loadChapterWorkspace(pp)
    const next = commitSnapshot(store, chapter, content)
    // 同章内容与最新一份快照完全一致时跳过冗余落盘（#139.P2c）
    if (next === store) return
    await saveChapterWorkspace(pp, next)
  })
}

/**
 * #201.10：删章时按章号清理 `.novel/chapter-workspace.json` 中残留的全文快照。
 * 使用与写入路径一致的标准化锁键，避免 Windows 路径分隔符差异导致不互斥。
 */
export async function deleteChapterWorkspaceSnapshot(
  projectPath: string,
  chapter: number,
): Promise<boolean> {
  const pp = normalizePath(projectPath)
  return withProjectLock(`chapter-workspace:${pp}`, async () => {
    const store = await loadChapterWorkspace(pp)
    const kept = store.snapshots.filter((s) => s.chapter !== chapter)
    if (kept.length === store.snapshots.length) return false
    await saveChapterWorkspace(pp, {
      snapshots: kept,
      lastUpdated: new Date().toISOString(),
    })
    return true
  })
}

function countWords(text: string): number {
  return countChapterBodyWords(text)
}

/**
 * 原子提交一份章节快照（追加栈顶；同章内容与该章最新快照完全一致时幂等去重；超上限淘汰最旧）。
 * 纯函数语义，返回新 store（调用方决定持久化）。
 */
export function commitSnapshot(
  store: ChapterWorkspaceStore,
  chapter: number,
  content: string,
  opts: { maxSnapshots?: number } = {},
): ChapterWorkspaceStore {
  for (let i = store.snapshots.length - 1; i >= 0; i -= 1) {
    if (store.snapshots[i]!.chapter === chapter) {
      if (store.snapshots[i]!.content === content) return store
      break
    }
  }
  const max = opts.maxSnapshots ?? CHAPTER_WORKSPACE_MAX_SNAPSHOTS
  const snapshot: ChapterSnapshot = {
    chapter,
    savedAt: new Date().toISOString(),
    wordCount: countWords(content),
    preview: [...content].slice(0, SNAPSHOT_PREVIEW_CHARS).join(""),
    content,
  }
  const snapshots = [...store.snapshots, snapshot]
  while (snapshots.length > max) snapshots.shift()
  return { snapshots, lastUpdated: new Date().toISOString() }
}

/** 列出某章的快照（栈序：旧→新），仅含摘要字段（不含全文，避免上下文污染）。 */
export function listSnapshots(
  store: ChapterWorkspaceStore,
  chapter: number,
): Array<Omit<ChapterSnapshot, "content">> {
  return store.snapshots
    .filter((s) => s.chapter === chapter)
    .map(({ chapter: c, savedAt, wordCount, preview }) => ({
      chapter: c,
      savedAt,
      wordCount,
      preview,
    }))
}

/** 取回某章第 index 份快照全文（0 基，栈序同 listSnapshots）。越界返回 null。 */
export function rollbackToSnapshot(
  store: ChapterWorkspaceStore,
  chapter: number,
  index: number,
): string | null {
  const forChapter = store.snapshots.filter((s) => s.chapter === chapter)
  if (index < 0 || index >= forChapter.length) return null
  return forChapter[index].content
}

export interface WorkspaceDiffSummary {
  addedLines: number
  removedLines: number
  unchangedLines: number
  wordDelta: number
}

/**
 * 行级变更摘要（确定性；不做 LCS 对齐——桌面工作区场景仅需规模感）：
 * 以多重集合差统计（相同行按出现次数抵消）。
 */
export function workspaceDiffSummary(
  before: string,
  after: string,
): WorkspaceDiffSummary {
  const beforeLines = before.split(/\r?\n/).filter((l) => l.trim() !== "")
  const afterLines = after.split(/\r?\n/).filter((l) => l.trim() !== "")
  const counter = new Map<string, number>()
  for (const l of beforeLines) counter.set(l, (counter.get(l) ?? 0) + 1)
  let unchanged = 0
  for (const l of afterLines) {
    const c = counter.get(l) ?? 0
    if (c > 0) {
      unchanged++
      counter.set(l, c - 1)
    }
  }
  const removed = beforeLines.length - unchanged
  const added = afterLines.length - unchanged
  return {
    addedLines: added,
    removedLines: removed,
    unchangedLines: unchanged,
    wordDelta: countWords(after) - countWords(before),
  }
}
