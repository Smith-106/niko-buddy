// SPDX-License-Identifier: GPL-3.0-only
// Activity tracking store for background operations (ingest, lint, query).

import { create } from "zustand"

/**
 * Describes a single tracked activity with lifecycle metadata.
 * Each activity progresses through running → done | error states.
 */
export interface ActivityItem {
  id: string
  type: "ingest" | "lint" | "query"
  title: string
  status: "running" | "done" | "error"
  detail: string
  filesWritten: string[]
  createdAt: number
}

/** Shape of the activity store state and actions. */
interface ActivityState {
  items: ActivityItem[]
  addItem: (item: Omit<ActivityItem, "id" | "createdAt">) => string
  updateItem: (id: string, updates: Partial<Pick<ActivityItem, "status" | "detail" | "filesWritten">>) => void
  appendDetail: (id: string, text: string) => void
  clearDone: () => void
}

/** Module-level monotonic counter for generating unique activity identifiers. */
let seqCounter = 0

/** #204.11：已完成/错误活动项保留上限（运行中活动不受裁剪）。 */
export const MAX_COMPLETED_ACTIVITY_ITEMS = 100
/** #204.11：单条活动 detail 字符串上限（16 KB）。 */
export const MAX_ACTIVITY_DETAIL_CHARS = 16_384

const DETAIL_TRUNCATED_SUFFIX = "\n...[truncated]"

function capActivityDetail(detail: string): string {
  if (detail.length <= MAX_ACTIVITY_DETAIL_CHARS) return detail
  const keep = Math.max(0, MAX_ACTIVITY_DETAIL_CHARS - DETAIL_TRUNCATED_SUFFIX.length)
  return `${detail.slice(0, keep)}${DETAIL_TRUNCATED_SUFFIX}`
}

function capCompletedActivityItems(items: ActivityItem[]): ActivityItem[] {
  let completedSeen = 0
  const result: ActivityItem[] = []
  for (const item of items) {
    if (item.status === "running") {
      result.push(item)
      continue
    }
    if (completedSeen < MAX_COMPLETED_ACTIVITY_ITEMS) {
      completedSeen += 1
      result.push(item)
    }
  }
  return result
}

/**
 * Zustand store that tracks background activities (file ingestion, linting,
 * search queries). New items are prepended so the most recent activity
 * appears first in the list.
 */
export const useActivityStore = create<ActivityState>((set) => ({
  items: [],

  addItem: (partial) => {
    const generatedId = `activity-${++seqCounter}`
    const timestamp = Date.now()
    const nextItem: ActivityItem = {
      ...partial,
      detail: capActivityDetail(partial.detail),
      id: generatedId,
      createdAt: timestamp,
    }
    set((prev) => ({
      items: capCompletedActivityItems([nextItem, ...prev.items]),
    }))
    return generatedId
  },

  updateItem: (targetId, patch) =>
    set((prev) => ({
      items: capCompletedActivityItems(
        prev.items.map((entry) =>
          entry.id === targetId
            ? {
                ...entry,
                ...patch,
                ...(patch.detail !== undefined ? { detail: capActivityDetail(patch.detail) } : {}),
              }
            : entry
        ),
      ),
    })),

  appendDetail: (targetId, fragment) =>
    set((prev) => ({
      items: prev.items.map((entry) =>
        entry.id === targetId
          ? { ...entry, detail: capActivityDetail(entry.detail + fragment) }
          : entry
      ),
    })),

  clearDone: () =>
    set((prev) => ({
      items: prev.items.filter((entry) => entry.status === "running"),
    })),
}))
