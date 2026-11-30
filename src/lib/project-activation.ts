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
import { logger, toErrorMessage } from "@/lib/utils"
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
 * 统一激活小说项目：先抢占目标项目占用锁并准备项目身份，再停用并保存旧项目定时导入后水合目标项目
 * （身份准备或水合失败时仅回滚新抢占的目标锁且保留旧项目锁），水合成功后再释放旧项目占用锁。
 */
export async function activateProjectLifecycle(
  params: ActivateProjectLifecycleParams,
): Promise<ProjectLifecycleActivationResult> {
  const targetPath = normalizePath(params.path).trim()
  if (!targetPath) {
    throw new Error(params.emptyPathError ?? "项目路径不能为空")
  }

  const { useWikiStore } = await import("@/stores/wiki-store")
  const wikiState = useWikiStore.getState()
  const currentProject = wikiState.project
  const oldScheduledConfig = wikiState.scheduledImportConfig
  const targetWasAlreadyCurrent = Boolean(
    currentProject && isSameAdoptedProjectRoot(currentProject.path, targetPath),
  )
  const isSwitching = Boolean(currentProject && !targetWasAlreadyCurrent)

  // 先抢占目标项目占用锁；若冲突抛错则保持当前活动项目锁与定时导入完全不受影响。
  const { claimProjectOwnership, releaseProjectOwnership } = await import("@/lib/project-owner")
  const claim = await claimProjectOwnership(targetPath)
  if (!claim.ok && claim.conflict && claim.occupant) {
    const verb = params.ownershipConflictVerb ?? "激活切换"
    throw new Error(
      `项目正被「${claim.occupant.app}」占用（${new Date(claim.occupant.startedAt).toLocaleTimeString()} 起），已拒绝${verb}`,
    )
  }

  const rollbackTargetOwnership = async () => {
    // 若目标原本就是当前已激活项目，失败时保留其原有占用锁，避免重开同项目失败把现持锁误释放。
    if (targetWasAlreadyCurrent) return
    try {
      await releaseProjectOwnership(targetPath)
    } catch (releaseErr) {
      // 降级留痕：激活回滚时释放目标锁失败不掩盖原始错误，但须留下排查上下文。
      logger.warn("project-activation", "激活失败回滚时释放目标项目占用锁失败（非致命）", {
        targetPath,
        error: toErrorMessage(releaseErr),
      })
    }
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
    try {
      const { ensureProjectId, upsertProjectInfo } = await import("@/lib/project-identity")
      const projectId = await ensureProjectId(targetPath)
      const projectName =
        params.name !== undefined && params.name.trim() !== ""
          ? params.name.trim()
          : fallbackName
      project = { id: projectId, name: projectName, path: targetPath }
      try {
        await upsertProjectInfo(project.id, project.path, project.name)
      } catch (err) {
        // 降级留痕：写入最近项目列表属于非关键索引更新，主激活路径与项目 ID 守卫不受影响。
        logger.warn("project-activation", "登记最近项目信息失败，按非致命降级继续激活", {
          projectId: project.id,
          projectPath: project.path,
          error: toErrorMessage(err),
        })
      }
    } catch (err) {
      await rollbackTargetOwnership()
      throw err
    }
  }

  // 在切换水合新项目前停用并保存旧项目定时导入配置（避免 hydrateProjectOnOpen 覆盖 store 状态）。
  if (isSwitching && currentProject) {
    try {
      const { stopScheduledImport } = await import("@/lib/scheduled-import")
      await stopScheduledImport()
    } catch (err) {
      // 降级留痕：停止旧定时导入失败不阻断项目切换，避免旧任务阻塞主流程。
      logger.warn("project-activation", "切换项目前停止旧定时导入失败（非致命）", {
        previousPath: currentProject.path,
        error: toErrorMessage(err),
      })
    }
    try {
      const { saveScheduledImportConfig } = await import("@/lib/project-store")
      await saveScheduledImportConfig(currentProject.path, oldScheduledConfig)
    } catch (err) {
      // 降级留痕：持久化旧定时导入配置失败不阻断目标项目激活。
      logger.warn("project-activation", "保存旧项目定时导入配置失败（非致命）", {
        previousPath: currentProject.path,
        error: toErrorMessage(err),
      })
    }
  }

  try {
    const { hydrateProjectOnOpen } = await import("@/lib/composition-root")
    await hydrateProjectOnOpen(
      project,
      params.mode === "create" ? { fromCreate: true } : undefined,
    )
  } catch (err) {
    await rollbackTargetOwnership()
    throw err
  }

  // 新项目水合成功后才释放旧项目占用锁，确保期间若目标失败则旧项目仍持锁。
  if (isSwitching && currentProject) {
    try {
      await releaseProjectOwnership(currentProject.path)
    } catch (err) {
      // 降级留痕：释放旧项目锁失败仅影响锁文件清理，目标项目已完整水合并持有新锁。
      logger.warn("project-activation", "切换完成后释放旧项目占用锁失败（非致命）", {
        previousPath: currentProject.path,
        error: toErrorMessage(err),
      })
    }
  }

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
    // 动态导入完成后再次核验组件挂载与活动项目引用，封堵 await 窗口期卸载/切换。
    if (
      !options.isMounted() ||
      !isSameAdoptedProjectRoot(options.getActiveProjectPath(), trimmedTarget)
    ) {
      return false
    }
    const storeState =
      typeof useWikiStore.getState === "function" ? useWikiStore.getState() : null
    const storeMatches =
      !storeState ||
      isSameAdoptedProjectRoot(storeState.project?.path ?? "", trimmedTarget)
    if (!storeMatches) return false

    options.setFileTree(tree)
    return true
  } catch (err) {
    // 降级留痕：文件树刷新属 UI 同步兜底，采纳正文落盘主流程不受影响。
    logger.warn("project-activation", "采纳后刷新项目文件树失败（非致命降级）", {
      targetRoot: trimmedTarget,
      error: toErrorMessage(err),
    })
    return false
  }
}
