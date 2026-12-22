// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

// 章节页 → 主控的目标交接（UX 审计批次二·8）：章节页「生成本章草稿」只预填主控目标并跳转，
// 不自动执行；用户在主控点「开始执行」才真正调模型。仅内存，不落盘、不进 status.json。
import i18n from "@/i18n"
import { normalizePath } from "@/lib/path-utils"
import { getProjectGeneration, registerProjectResetCallback } from "@/lib/project-reset-registry"

export type MainControlTab = "run" | "drafts" | "context" | "live"

interface ScopedHandoffEntry<T> {
  readonly value: T
  readonly generation: number
}

const GLOBAL_HANDOFF_KEY = "__global__"
const pendingGoals = new Map<string, ScopedHandoffEntry<string>>()
const pendingTabs = new Map<string, ScopedHandoffEntry<MainControlTab>>()

registerProjectResetCallback("main-control-handoff", () => {
  pendingGoals.clear()
  pendingTabs.clear()
})

function resolveHandoffKey(projectPath?: string): string {
  const trimmed = projectPath?.trim()
  return trimmed ? normalizePath(trimmed) : GLOBAL_HANDOFF_KEY
}

function readEntry<T>(map: Map<string, ScopedHandoffEntry<T>>, key: string): T | null {
  const entry = map.get(key)
  if (!entry) return null
  if (key !== GLOBAL_HANDOFF_KEY && entry.generation !== getProjectGeneration()) {
    map.delete(key)
    return null
  }
  return entry.value
}

/** 写入待交接的主控目标（按 projectPath + projectGeneration 隔离，覆盖该项目的上一次未取走的值）。 */
export function setMainControlGoalHandoff(goal: string, projectPath?: string): void {
  const key = resolveHandoffKey(projectPath)
  const trimmed = goal.trim()
  if (trimmed) {
    pendingGoals.set(key, { value: trimmed, generation: getProjectGeneration() })
  } else {
    pendingGoals.delete(key)
  }
}

/** 只读不清空（供 useState 初始化；StrictMode 下初始化会跑两次；按 projectPath + generation 校验不回退全局）。 */
export function peekMainControlGoalHandoff(projectPath?: string): string | null {
  return readEntry(pendingGoals, resolveHandoffKey(projectPath))
}

/** 清空待交接目标（主控挂载后在 effect 里调用）。 */
export function clearMainControlGoalHandoff(projectPath?: string): void {
  pendingGoals.delete(resolveHandoffKey(projectPath))
}

/** 写入待交接的主控页签（按 projectPath + projectGeneration 隔离，纯内存，不落盘）。 */
export function setMainControlTabHandoff(tab: MainControlTab, projectPath?: string): void {
  pendingTabs.set(resolveHandoffKey(projectPath), { value: tab, generation: getProjectGeneration() })
}

/** 只读不清空待交接页签（供 useState 初始化；按 projectPath + generation 校验不回退全局）。 */
export function peekMainControlTabHandoff(projectPath?: string): MainControlTab | null {
  return readEntry(pendingTabs, resolveHandoffKey(projectPath))
}

/** 清空待交接页签（主控挂载后在 effect 里调用）。 */
export function clearMainControlTabHandoff(projectPath?: string): void {
  pendingTabs.delete(resolveHandoffKey(projectPath))
}

/** 章节页默认目标文案：按章节标题生成一句作者语言的目标。 */
export function buildChapterDraftGoal(chapterTitle: string): string {
  const title = chapterTitle.trim()
  return title
    ? i18n.t("components.novelD.mainControlHandoff.chapterGoalWithTitle", { title })
    : i18n.t("components.novelD.mainControlHandoff.nextChapterGoal")
}
