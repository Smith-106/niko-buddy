import type { TraceWebSearch } from "./context-trace"
import type { TraceMcpCall } from "./mcp-trace"
import { normalizePath } from "@/lib/path-utils"

let fsCommandsPromise: Promise<typeof import("@/commands/fs")> | null = null

function loadFsCommands(): Promise<typeof import("@/commands/fs")> {
  if (!fsCommandsPromise) {
    fsCommandsPromise = import("@/commands/fs").catch((err) => {
      fsCommandsPromise = null
      throw err
    })
  }
  return fsCommandsPromise
}

export interface TaskBreakpoint {
  taskId: string
  taskGoal: string
  completedStages: string[]
  currentStage: string
  usedSkills: string[]
  usedTools: string[]
  searches: TraceWebSearch[]
  mcpCalls: TraceMcpCall[]
  createdAt: number
  updatedAt: number
}

export function createTaskBreakpoint(params: {
  taskId?: string
  taskGoal: string
  completedStages?: string[]
  currentStage: string
  usedSkills?: string[]
  usedTools?: string[]
  searches?: TraceWebSearch[]
  mcpCalls?: TraceMcpCall[]
}): TaskBreakpoint {
  const now = Date.now()
  return {
    taskId: params.taskId || `task_${now}_${Math.random().toString(36).slice(2, 8)}`,
    taskGoal: params.taskGoal,
    completedStages: params.completedStages || [],
    currentStage: params.currentStage,
    usedSkills: params.usedSkills || [],
    usedTools: params.usedTools || [],
    searches: params.searches || [],
    mcpCalls: params.mcpCalls || [],
    createdAt: now,
    updatedAt: now,
  }
}

export function updateBreakpointStage(
  bp: TaskBreakpoint,
  newStage: string,
  completedStage?: string
): TaskBreakpoint {
  return {
    ...bp,
    completedStages: completedStage
      ? [...bp.completedStages, completedStage]
      : bp.completedStages,
    currentStage: newStage,
    updatedAt: Date.now(),
  }
}

function sanitizeBreakpointScope(scope: string): string {
  const sanitized = scope.trim().replace(/[^a-zA-Z0-9._-]+/g, "-")
  return sanitized || "default"
}

function resolveTaskBreakpointPath(projectPath: string, scope?: string): string {
  const pp = normalizePath(projectPath)
  const trimmedScope = scope?.trim()
  if (trimmedScope) {
    return `${pp}/.qm/breakpoints/${sanitizeBreakpointScope(trimmedScope)}.json`
  }
  return `${pp}/.qm/breakpoint.json`
}

export async function saveTaskBreakpoint(
  projectPath: string,
  breakpoint: TaskBreakpoint,
  scope?: string,
): Promise<void> {
  const { writeFileAtomic } = await loadFsCommands()
  const filePath = resolveTaskBreakpointPath(projectPath, scope)
  await writeFileAtomic(filePath, JSON.stringify(breakpoint, null, 2))
}

export async function loadTaskBreakpoint(
  projectPath: string,
  scope?: string,
): Promise<TaskBreakpoint | null> {
  try {
    const { readFile, fileExists } = await loadFsCommands()
    const filePath = resolveTaskBreakpointPath(projectPath, scope)
    const exists = await fileExists(filePath)
    if (!exists) return null
    const content = await readFile(filePath)
    return JSON.parse(content) as TaskBreakpoint
  } catch {
    return null
  }
}

export async function clearTaskBreakpoint(
  projectPath: string,
  scope?: string,
): Promise<void> {
  try {
    const { writeFileAtomic } = await loadFsCommands()
    const filePath = resolveTaskBreakpointPath(projectPath, scope)
    await writeFileAtomic(filePath, JSON.stringify(null))
  } catch {
    // Ignore clear errors
  }
}

export function buildBreakpointResumePrompt(bp: TaskBreakpoint): string {
  return [
    "## 任务断点恢复",
    "",
    `原始用户请求：${bp.taskGoal}`,
    `已完成阶段：${bp.completedStages.length > 0 ? bp.completedStages.join(" → ") : "无"}`,
    `当前阶段：${bp.currentStage}`,
    `已使用的 Skill：${bp.usedSkills.length > 0 ? bp.usedSkills.join(", ") : "无"}`,
    bp.searches.length > 0 ? `已执行的搜索：${bp.searches.map((s) => s.query).join(", ")}` : "",
    bp.mcpCalls.length > 0 ? `已完成的 MCP 调用：${bp.mcpCalls.length} 次` : "",
    "",
    "请基于以上已完成的阶段继续执行，不要从头开始。",
  ]
    .filter(Boolean)
    .join("\n")
}
