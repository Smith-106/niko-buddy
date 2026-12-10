/**
 * 零依赖的项目重置活跃态注册表。
 * 用于在冷启动首次打开项目（尚无历史活跃项目与已启动后台子系统）时跳过重型动态模块加载，
 * 并在项目切换时统一调度轻量模块（如侧栏字数缓存）的同步重置回调。
 */

type ProjectResetCallback = () => void

let coldStartSkipArmed = false
let coldStartSkipConsumed = false
let projectSessionActive = false
let projectGeneration = 0
const activeSubsystems = new Set<string>()
const resetCallbacks = new Map<string, ProjectResetCallback>()

/**
 * 启用冷启动跳过守卫（由应用壳层初始化时调用，全生命周期仅生效一次）。
 * 未调用时（例如独立单元测试直接调用 resetProjectState）默认执行完整后台清理。
 */
export function armColdStartResetSkip(): void {
  if (coldStartSkipConsumed || projectSessionActive || activeSubsystems.size > 0) {
    return
  }
  coldStartSkipArmed = true
}

/** 标记当前会话已打开项目，永久解除冷启动跳过，后续 resetProjectState 必须执行完整清理。 */
export function markProjectSessionActive(): void {
  projectSessionActive = true
  coldStartSkipArmed = false
  coldStartSkipConsumed = true
}

/** 标记某后台子系统已启动，即使在冷启动阶段也不可跳过清理，并永久解除冷启动跳过。 */
export function markProjectSubsystemActive(subsystemId: string): void {
  activeSubsystems.add(subsystemId)
  coldStartSkipArmed = false
  coldStartSkipConsumed = true
}

/** 清理完成后重置活跃态标记（不恢复冷启动跳过资格）。 */
export function clearProjectSessionActive(): void {
  projectSessionActive = false
  activeSubsystems.clear()
}

/** 判断当前是否为冷启动首次打开项目且无需触发后台重模块加载。 */
export function shouldSkipColdStartReset(): boolean {
  return (
    coldStartSkipArmed &&
    !coldStartSkipConsumed &&
    !projectSessionActive &&
    activeSubsystems.size === 0
  )
}

/**
 * 原子检查并消费一次性冷启动跳过资格。
 * 仅在真正冷启动首次调用时返回 true，并立即永久解除，杜绝 A → Welcome → B 误跳过清理。
 */
export function consumeColdStartResetSkip(): boolean {
  if (!shouldSkipColdStartReset()) {
    return false
  }
  coldStartSkipArmed = false
  coldStartSkipConsumed = true
  return true
}

/** 递增项目会话代际令牌（打开新项目或切回欢迎屏时用于使在途异步水合任务失效）。 */
export function advanceProjectGeneration(): number {
  projectGeneration += 1
  return projectGeneration
}

/** 读取当前项目会话代际令牌。 */
export function getProjectGeneration(): number {
  return projectGeneration
}

/** 仅限单元测试使用：重置全部模块级状态以便用例间完全隔离。 */
export function resetProjectResetRegistryForTest(): void {
  coldStartSkipArmed = false
  coldStartSkipConsumed = false
  projectSessionActive = false
  projectGeneration = 0
  activeSubsystems.clear()
  resetCallbacks.clear()
}

/** 判断是否存在活跃项目或已登记的后台子系统。 */
export function hasActiveProjectSession(): boolean {
  return projectSessionActive || activeSubsystems.size > 0
}

/** 注册轻量级同步重置回调（如模块级缓存清理），返回注销函数。 */
export function registerProjectResetCallback(
  id: string,
  callback: ProjectResetCallback,
): () => void {
  resetCallbacks.set(id, callback)
  return () => {
    if (resetCallbacks.get(id) === callback) {
      resetCallbacks.delete(id)
    }
  }
}

/** 执行全部已注册的轻量级同步重置回调。 */
export function runRegisteredProjectResetCallbacks(): void {
  for (const [id, callback] of resetCallbacks.entries()) {
    try {
      callback()
    } catch (err) {
      console.warn(`[Project Reset Registry] reset callback "${id}" failed:`, err)
    }
  }
}
