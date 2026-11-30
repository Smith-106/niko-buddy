// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * 项目生命周期激活与采纳后目录树刷新共享原语。
 *
 * 防环约束：仅静态导入 `@/lib/path-utils` 与纯类型 `@/types/wiki`；
 * 运行时 store、composition-root、项目锁与命令模块均按需动态 `await import(...)`，
 * 避免 `main-control-project-tools` 等调用方引入顶层模块环路。
 */
import { arePathsEqual, normalizePath } from "@/lib/path-utils"
import type { FileNode, WikiProject } from "@/types/wiki"

export interface ProjectLifecycleActivationResult {
  projectPath: string
  projectId: string
  name: string
  mode: "create" | "open" | "switch"
}

export interface ActivateProjectLifecycleParams {
  path: string
  id?: string
  name?: string
  mode: "create" | "open" | "switch"
  emptyPathError?: string
  ownershipConflictVerb?: string
}

export interface RefreshAdoptedProjectFileTreeOptions {
  targetRoot: string
  getActiveProjectPath: () => string
  isMounted: () => boolean
  setFileTree?: ((tree: FileNode[]) => void) | null
  isDesktop?: () => boolean
}

function isSameAdoptedProjectRoot(candidatePath: string, targetRoot: string): boolean {
  const trimmedCandidate = candidatePath.trim()
  if (!trimmedCandidate) return false
  return (
    trimmedCandidate === targetRoot ||
    normalizePath(trimmedCandidate) === normalizePath(targetRoot) ||
    arePathsEqual(trimmedCandidate, targetRoot)
  )
}

/**
 * 统一激活小说项目：释放旧项目定时导入与占用锁 -> 抢占目标项目占用锁 ->
 * （缺失 id 时补齐/登记身份）-> 调用 composition-root 完整水合项目。
 */
export async function activateProjectLifecycle(
  params: ActivateProjectLifecycleParams,
): Promise<ProjectLifecycleActivationResult> {
  const targetPath = normalizePath(params.path).trim()
  if (!targetPath) {
    throw new Error(params.emptyPathError ?? "项目路径不能为空")
  }

  const { useWikiStore } = await import("@/stores/wiki-store")
  const currentProject = useWikiStore.getState().project
  if (
    currentProject &&
    !isSameAdoptedProjectRoot(currentProject.path, targetPath)
  ) {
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
    const verb = params.ownershipConflictVerb ?? "激活切换"
    throw new Error(
      `项目正被「${claim.occupant.app}」占用（${new Date(claim.occupant.startedAt).toLocaleTimeString()} 起），已拒绝${verb}`,
    )
  }

  const fallbackName = targetPath.split("/").filter(Boolean).pop() ?? "Novel"
  let project: WikiProject
  if (params.id !== undefined) {
    project = {
      id: params.id,
      name: params.name ?? fallbackName,
      path: targetPath,
    }
  } else {
    const { ensureProjectId, upsertProjectInfo } = await import("@/lib/project-identity")
    const projectId = await ensureProjectId(targetPath)
    const projectName =
      params.name !== undefined && params.name.trim() !== ""
        ? params.name.trim()
        : fallbackName
    project = { id: projectId, name: projectName, path: targetPath }
    await upsertProjectInfo(project.id, project.path, project.name).catch(() => {})
  }

  const { hydrateProjectOnOpen } = await import("@/lib/composition-root")
  await hydrateProjectOnOpen(
    project,
    params.mode === "create" ? { fromCreate: true } : undefined,
  )

  return {
    projectPath: project.path,
    projectId: project.id,
    name: project.name,
    mode: params.mode,
  }
}

/**
 * 章节采纳落盘后安全刷新项目文件树（挂载守卫 + ref/store 双重防串库比对）。
 */
export async function refreshAdoptedProjectFileTree(
  options: RefreshAdoptedProjectFileTreeOptions,
): Promise<boolean> {
  const trimmedTarget = options.targetRoot.trim()
  if (!trimmedTarget || !options.setFileTree) return false

  const desktop = options.isDesktop
    ? options.isDesktop()
    : (await import("@/lib/platform")).isTauri()
  if (!desktop) return false

  try {
    const { listDirectory } = await import("@/commands/fs")
    const tree = await listDirectory(normalizePath(trimmedTarget))
    if (!Array.isArray(tree) || !options.isMounted()) return false
    if (!isSameAdoptedProjectRoot(options.getActiveProjectPath(), trimmedTarget)) {
      return false
    }

    const { useWikiStore } = await import("@/stores/wiki-store")
    const storeState =
      typeof useWikiStore.getState === "function" ? useWikiStore.getState() : null
    const storeMatches =
      !storeState ||
      isSameAdoptedProjectRoot(storeState.project?.path ?? "", trimmedTarget)
    if (!storeMatches) return false

    options.setFileTree(tree)
    return true
  } catch {
    return false
  }
}
