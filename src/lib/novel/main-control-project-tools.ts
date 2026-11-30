/**
 * MainControl 项目生命周期工具（opt-in 确认式）。
 *
 * W3-4 设计约束：
 * - `project_create`、`project_open`、`project_switch` 属于高影响工作区操作，
 *   全部标记为 `category: "write"` + `permission: "confirm"`，绝不静默执行。
 * - 默认不暴露在基础 22 项 `MAIN_CONTROL_TOOLS` 中，仅当调用方显式传
 *   `enableProjectLifecycleTools: true` 时才在运行时挂载到工具列表。
 * - 任何路径在 `generatePreview` 与 `execute` 两端均必须通过严格的词法边界校验与
 *   `getTrustedWorkspaceRoots()` 受信任工作区根目录校验（fail-closed）；对 `@/lib/composition-root`
 *   等可能反向引用 `novel` 的模块采用动态 `await import()`，保持零静态循环依赖。
 */
import { createProject, openProject } from "@/commands/fs"
import { getTrustedWorkspaceRoots } from "@/commands/mcp-server"
import type { Tool } from "@/lib/agent/types"
import {
  hasUnsafeEncodedPathTokens,
  isAbsolutePath,
  isPathInside,
  normalizeLexicalPath,
  normalizePath,
} from "@/lib/path-utils"
import type { WikiProject } from "@/types/wiki"
import { toErrorMessage } from "@/lib/utils"
import { formatMainControlMcpOutput } from "./main-control-mcp-tools"

export const MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES = [
  "project_create",
  "project_open",
  "project_switch",
] as const

export type MainControlProjectLifecycleToolName =
  (typeof MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES)[number]

export interface ProjectLifecycleActivationResult {
  projectPath: string
  projectId: string
  name: string
  mode: "create" | "open" | "switch"
}

export interface MainControlProjectToolDeps {
  getTrustedWorkspaceRoots: () => Promise<string[]>
  createProject: (name: string, parentDir: string) => Promise<WikiProject>
  openProject: (path: string) => Promise<WikiProject>
  activateProject: (params: {
    project: WikiProject
    mode: "create" | "open" | "switch"
  }) => Promise<ProjectLifecycleActivationResult>
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const RESERVED_NAME_CHAR_RE = /[<>:"|?*]/

function isFilesystemRootPath(normalizedLexical: string): boolean {
  if (normalizedLexical === "/") return true
  // Windows 盘符根目录：C:/
  if (/^[A-Za-z]:\/?$/.test(normalizedLexical)) return true
  // Verbatim Windows 盘符根目录：//?/C:/
  if (/^\/\/\?\/[A-Za-z]:\/?$/.test(normalizedLexical)) return true
  // UNC 服务器或共享根目录：//server 或 //server/share 或 //?/UNC/server/share
  if (/^\/\/[^/]+(?:\/[^/]+)?\/?$/.test(normalizedLexical)) return true
  if (/^\/\/\?\/UNC\/[^/]+\/[^/]+\/?$/i.test(normalizedLexical)) return true
  return false
}

function assertSafeProjectName(rawName: unknown): string {
  if (typeof rawName !== "string") {
    throw new Error("name 参数必须为非空字符串")
  }
  if (CONTROL_CHAR_RE.test(rawName)) {
    throw new Error("项目名称包含非法控制字符")
  }
  if (rawName.trim() === "" || rawName !== rawName.trim()) {
    throw new Error("项目名称不能为空或包含首尾空白")
  }
  if (rawName === "." || rawName === "..") {
    throw new Error("项目名称不能为 '.' 或 '..'")
  }
  if (rawName.includes("/") || rawName.includes("\\") || rawName.includes("..")) {
    throw new Error("项目名称必须是单层安全目录名，不能包含路径分隔符或 '..'")
  }
  if (hasUnsafeEncodedPathTokens(rawName)) {
    throw new Error("项目名称包含非法编码路径字符")
  }
  if (RESERVED_NAME_CHAR_RE.test(rawName) || rawName.endsWith(".")) {
    throw new Error("项目名称包含系统保留字符或非法后缀")
  }
  return rawName
}

function assertValidLexicalAbsoluteDirPath(rawPath: unknown, label: string): string {
  if (typeof rawPath !== "string") {
    throw new Error(`${label} 参数必须为非空字符串`)
  }
  if (CONTROL_CHAR_RE.test(rawPath)) {
    throw new Error(`${label} 包含非法控制字符`)
  }
  if (rawPath.trim() === "" || rawPath !== rawPath.trim()) {
    throw new Error(`${label} 不能为空或包含首尾空白`)
  }
  if (hasUnsafeEncodedPathTokens(rawPath)) {
    throw new Error(`${label} 包含非法编码穿越字符`)
  }
  if (!isAbsolutePath(rawPath)) {
    throw new Error(`${label} 必须为绝对路径：${rawPath}`)
  }
  // 显式拦截任何 "." / ".." 路径段（包含 \\.\ 设备前缀与任意目录穿越），避免词法归并吞掉攻击片段。
  const segments = rawPath.split(/[\\/]+/)
  if (segments.some((seg) => seg === "." || seg === "..")) {
    throw new Error(`${label} 包含非法的 '.' 或 '..' 路径穿越段：${rawPath}`)
  }
  const normalized = normalizeLexicalPath(rawPath)
  if (!normalized) {
    throw new Error(`${label} 路径无法安全规范化或越界：${rawPath}`)
  }
  if (isFilesystemRootPath(normalized)) {
    throw new Error(`${label} 不能指向磁盘根目录或文件系统根目录：${normalized}`)
  }
  return normalized
}

function normalizeTrustedRoots(roots: readonly string[]): string[] {
  const clean: string[] = []
  for (const root of roots) {
    if (typeof root !== "string") continue
    if (CONTROL_CHAR_RE.test(root) || root.trim() === "" || root !== root.trim()) continue
    if (hasUnsafeEncodedPathTokens(root) || !isAbsolutePath(root)) continue
    if (root.split(/[\\/]+/).some((seg) => seg === "." || seg === "..")) continue
    const normalized = normalizeLexicalPath(root)
    if (!normalized || isFilesystemRootPath(normalized)) continue
    clean.push(normalized)
  }
  return clean
}

/**
 * 校验候选项目或父目录路径是否处于受信任工作区根目录边界内（fail-closed）。
 */
export function assertTrustedWorkspaceProjectPath(
  rawPath: unknown,
  trustedRoots: readonly string[],
  label = "path",
): { normalizedTarget: string; matchedRoot: string } {
  const normalizedTarget = assertValidLexicalAbsoluteDirPath(rawPath, label)
  const validRoots = normalizeTrustedRoots(trustedRoots)
  if (validRoots.length === 0) {
    throw new Error(
      "未配置受信任工作区根目录，已拒绝项目路径操作（请先在「设置 → 外部控制」中添加受信任工作区目录）",
    )
  }
  const matchedRoot = validRoots.find((root) => isPathInside(normalizedTarget, root))
  if (!matchedRoot) {
    throw new Error(
      `目标路径不在受信任工作区根目录范围内：${normalizedTarget}（已配置根目录数：${validRoots.length}）`,
    )
  }
  return { normalizedTarget, matchedRoot }
}

function resolveProjectCreateTarget(
  nameParam: unknown,
  parentDirParam: unknown,
  trustedRoots: readonly string[],
): {
  safeName: string
  cleanParent: string
  targetPath: string
  matchedRoot: string
} {
  const safeName = assertSafeProjectName(nameParam)
  const { normalizedTarget: cleanParent, matchedRoot } = assertTrustedWorkspaceProjectPath(
    parentDirParam,
    trustedRoots,
    "parentDir",
  )
  const rawTarget = `${cleanParent.replace(/\/+$/, "")}/${safeName}`
  const { normalizedTarget: targetPath } = assertTrustedWorkspaceProjectPath(
    rawTarget,
    trustedRoots,
    "targetPath",
  )
  return { safeName, cleanParent, targetPath, matchedRoot }
}

async function defaultActivateProject(params: {
  project: WikiProject
  mode: "create" | "open" | "switch"
}): Promise<ProjectLifecycleActivationResult> {
  const targetPath = normalizePath(params.project.path)
  const { useWikiStore } = await import("@/stores/wiki-store")
  const currentProject = useWikiStore.getState().project
  if (currentProject && normalizePath(currentProject.path) !== targetPath) {
    await import("@/lib/scheduled-import")
      .then(({ stopScheduledImport }) => stopScheduledImport())
      .catch(() => {})
    await import("@/lib/project-store")
      .then(({ saveScheduledImportConfig }) =>
        saveScheduledImportConfig(
          currentProject.path,
          useWikiStore.getState().scheduledImportConfig,
        ),
      )
      .catch(() => {})
    await import("@/lib/project-owner")
      .then(({ releaseProjectOwnership }) => releaseProjectOwnership(currentProject.path))
      .catch(() => {})
  }

  const { claimProjectOwnership } = await import("@/lib/project-owner")
  const claim = await claimProjectOwnership(targetPath)
  if (!claim.ok && claim.conflict && claim.occupant) {
    throw new Error(
      `项目正被「${claim.occupant.app}」占用（${new Date(claim.occupant.startedAt).toLocaleTimeString()} 起），已拒绝激活切换`,
    )
  }

  const { hydrateProjectOnOpen } = await import("@/lib/composition-root")
  const normalizedProject: WikiProject = {
    id: params.project.id,
    name: params.project.name,
    path: targetPath,
  }
  await hydrateProjectOnOpen(
    normalizedProject,
    params.mode === "create" ? { fromCreate: true } : undefined,
  )

  return {
    projectPath: normalizedProject.path,
    projectId: normalizedProject.id,
    name: normalizedProject.name,
    mode: params.mode,
  }
}

function createOpenOrSwitchTool(
  mode: "open" | "switch",
  deps: MainControlProjectToolDeps,
): Tool {
  const toolName: MainControlProjectLifecycleToolName =
    mode === "open" ? "project_open" : "project_switch"
  const actionLabel = mode === "open" ? "打开并激活项目" : "切换并激活项目"

  return {
    name: toolName,
    description:
      mode === "open"
        ? "在已配置的受信任工作区根目录内打开并激活现有 Niko Buddy 项目（写前需用户确认）。"
        : "将当前工作区切换到受信任工作区根目录内的另一个现有 Niko Buddy 项目（写前需用户确认）。",
    category: "write",
    permission: "confirm",
    parameters: {
      path: {
        type: "string",
        description: "目标项目的绝对目录路径（必须位于已配置的受信任工作区根目录内）",
        required: true,
      },
    },
    generatePreview: async (params) => {
      const roots = await deps.getTrustedWorkspaceRoots()
      const { normalizedTarget, matchedRoot } = assertTrustedWorkspaceProjectPath(
        params.path,
        roots,
        "path",
      )
      return [
        `${actionLabel}（需要用户确认后生效）`,
        `目标工作区路径：${normalizedTarget}`,
        `匹配受信任根目录：${matchedRoot}`,
      ].join("\n")
    },
    execute: async (params) => {
      try {
        const roots = await deps.getTrustedWorkspaceRoots()
        const { normalizedTarget, matchedRoot } = assertTrustedWorkspaceProjectPath(
          params.path,
          roots,
          "path",
        )
        const project = await deps.openProject(normalizedTarget)
        assertTrustedWorkspaceProjectPath(project.path, roots, "project.path")
        const activated = await deps.activateProject({ project, mode })
        return formatMainControlMcpOutput({
          ...activated,
          trustedRoot: matchedRoot,
          confirmed: true,
        })
      } catch (err) {
        return `错误：${toolName} 执行失败 - ${toErrorMessage(err)}`
      }
    },
  }
}

/**
 * 构建 MainControl opt-in 项目生命周期确认工具（project_create / project_open / project_switch）。
 *
 * 仅应在 `enableProjectLifecycleTools === true` 时注册；所有工具均为 confirm 级别且只做受信任目录边界内操作。
 */
export function createMainControlProjectTools(
  deps?: Partial<MainControlProjectToolDeps>,
): Tool[] {
  const resolvedDeps: MainControlProjectToolDeps = {
    getTrustedWorkspaceRoots: deps?.getTrustedWorkspaceRoots ?? getTrustedWorkspaceRoots,
    createProject: deps?.createProject ?? createProject,
    openProject: deps?.openProject ?? openProject,
    activateProject: deps?.activateProject ?? defaultActivateProject,
  }

  const createProjectTool: Tool = {
    name: "project_create",
    description:
      "在已配置的受信任工作区根目录内新建并激活 Niko Buddy 项目（写前需用户确认）。",
    category: "write",
    permission: "confirm",
    parameters: {
      name: {
        type: "string",
        description: "新项目目录名（单层安全目录名，不含路径分隔符、'.' 或 '..'）",
        required: true,
      },
      parentDir: {
        type: "string",
        description: "新项目父目录的绝对路径（必须位于已配置的受信任工作区根目录内）",
        required: true,
      },
    },
    generatePreview: async (params) => {
      const roots = await resolvedDeps.getTrustedWorkspaceRoots()
      const { safeName, cleanParent, targetPath, matchedRoot } = resolveProjectCreateTarget(
        params.name,
        params.parentDir,
        roots,
      )
      return [
        `新建并激活项目「${safeName}」（需要用户确认后生效）`,
        `目标工作区路径：${targetPath}`,
        `父目录：${cleanParent}`,
        `匹配受信任根目录：${matchedRoot}`,
      ].join("\n")
    },
    execute: async (params) => {
      try {
        const roots = await resolvedDeps.getTrustedWorkspaceRoots()
        const { safeName, cleanParent, matchedRoot } = resolveProjectCreateTarget(
          params.name,
          params.parentDir,
          roots,
        )
        const project = await resolvedDeps.createProject(safeName, cleanParent)
        assertTrustedWorkspaceProjectPath(project.path, roots, "project.path")
        const activated = await resolvedDeps.activateProject({ project, mode: "create" })
        return formatMainControlMcpOutput({
          ...activated,
          trustedRoot: matchedRoot,
          confirmed: true,
        })
      } catch (err) {
        return `错误：project_create 执行失败 - ${toErrorMessage(err)}`
      }
    },
  }

  return [
    createProjectTool,
    createOpenOrSwitchTool("open", resolvedDeps),
    createOpenOrSwitchTool("switch", resolvedDeps),
  ]
}
