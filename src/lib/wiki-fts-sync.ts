import { isTauri } from "@/lib/platform"
import { toErrorMessage } from "@/lib/utils"

export type WikiFtsSyncOp = "upsertWikiFtsNative" | "deleteWikiFtsNative"

export interface WikiFtsSyncFailure {
  key: string
  projectPath: string
  filePath: string
  op: WikiFtsSyncOp
  error: string
  failedAt: string
  attempts: number
}

export interface WikiFtsSyncStats {
  pendingFailureCount: number
  maxQueueSize: number
  totalFailuresRecorded: number
  totalRecovered: number
  evictedCount: number
}

export interface WikiFtsRetrySchedulerOptions {
  baseIntervalMs?: number
  maxBackoffMs?: number
  maxAttemptsPerEntry?: number
}

const MAX_FTS_FAILURE_QUEUE = 200
const WIKI_FTS_SYNC_CONCURRENCY = 12
const DEFAULT_RETRY_BASE_INTERVAL_MS = 15_000
const DEFAULT_RETRY_MAX_BACKOFF_MS = 300_000
const DEFAULT_RETRY_MAX_ATTEMPTS = 5
const failureQueue = new Map<string, WikiFtsSyncFailure>()
let totalFailuresRecorded = 0
let totalRecovered = 0
let evictedCount = 0

interface ActiveRetryScheduler {
  id: number
  projectPath: string
  baseIntervalMs: number
  maxBackoffMs: number
  maxAttemptsPerEntry: number
  currentDelayMs: number
  timer: ReturnType<typeof setTimeout> | null
  inFlight: boolean
  stopped: boolean
  warnedExhaustedKeys: Set<string>
}

let nextSchedulerId = 0
let activeRetryScheduler: ActiveRetryScheduler | null = null

function normalizeFtsProjectPath(projectPath: string): string {
  return projectPath.replace(/\\/g, "/").replace(/\/+$/, "")
}

function buildFailureKey(projectPath: string, op: WikiFtsSyncOp, filePath: string): string {
  return `${normalizeFtsProjectPath(projectPath)}\0${op}\0${filePath}`
}

function recordSyncFailure(projectPath: string, op: WikiFtsSyncOp, filePath: string, error: string): void {
  const trimmedPath = filePath.trim()
  if (!trimmedPath) return
  const key = buildFailureKey(projectPath, op, trimmedPath)
  const existing = failureQueue.get(key)
  if (existing) {
    failureQueue.delete(key)
  } else if (failureQueue.size >= MAX_FTS_FAILURE_QUEUE) {
    const oldestKey = failureQueue.keys().next().value
    if (oldestKey !== undefined) {
      failureQueue.delete(oldestKey)
      evictedCount += 1
    }
  }
  failureQueue.set(key, {
    key,
    projectPath: normalizeFtsProjectPath(projectPath),
    filePath: trimmedPath,
    op,
    error,
    failedAt: new Date().toISOString(),
    attempts: (existing?.attempts ?? 0) + 1,
  })
  totalFailuresRecorded += 1
}

function clearFailureOnSuccess(projectPath: string, op: WikiFtsSyncOp, filePath: string): void {
  const key = buildFailureKey(projectPath, op, filePath.trim())
  if (failureQueue.delete(key)) {
    totalRecovered += 1
    activeRetryScheduler?.warnedExhaustedKeys.delete(key)
  }
}

async function syncWikiFtsBatch(
  projectPath: string | null | undefined,
  filePaths: readonly string[],
  op: WikiFtsSyncOp,
  warnMessage: string,
): Promise<void> {
  if (!projectPath || !projectPath.trim() || filePaths.length === 0) return

  let handler: ((pp: string, fp: string, options?: { throwOnError?: boolean }) => Promise<unknown>) | undefined
  try {
    const mod = await import("@/lib/novel/kernel")
    handler = mod?.[op]
  } catch (err) {
    const errMsg = toErrorMessage(err)
    for (const filePath of filePaths) {
      recordSyncFailure(projectPath, op, filePath, errMsg)
    }
    console.warn(warnMessage, errMsg)
    return
  }
  if (typeof handler !== "function") {
    const errMsg = `wiki-fts-native handler unavailable: ${op}`
    for (const filePath of filePaths) {
      recordSyncFailure(projectPath, op, filePath, errMsg)
    }
    console.warn(warnMessage, errMsg)
    return
  }

  const validPaths = filePaths.filter((filePath) => Boolean(filePath && filePath.trim()))
  if (validPaths.length === 0) return

  type BatchOutcome =
    | { ok: true; filePath: string; cleared: boolean }
    | { ok: false; filePath: string; errMsg: string }

  const outcomes: BatchOutcome[] = new Array(validPaths.length)
  const workerCount = Math.min(WIKI_FTS_SYNC_CONCURRENCY, validPaths.length)
  const activeHandler = handler
  let cursor = 0

  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < validPaths.length) {
      const idx = cursor
      cursor += 1
      const filePath = validPaths[idx]!
      try {
        const result = await activeHandler(projectPath, filePath, { throwOnError: true })
        if (isTauri() && result === null) {
          throw new Error(`${op} failed (returned null in Tauri runtime)`)
        }
        outcomes[idx] = { ok: true, filePath, cleared: result !== null }
      } catch (err) {
        outcomes[idx] = { ok: false, filePath, errMsg: toErrorMessage(err) }
      }
    }
  })

  await Promise.all(workers)

  // 按输入顺序应用成功恢复与失败入队，保证有界 FIFO 淘汰确定性
  for (const outcome of outcomes) {
    if (outcome.ok) {
      if (outcome.cleared) {
        clearFailureOnSuccess(projectPath, op, outcome.filePath)
      }
    } else {
      recordSyncFailure(projectPath, op, outcome.filePath, outcome.errMsg)
      console.warn(warnMessage, outcome.errMsg)
    }
  }
}

/** 在 Wiki Markdown 文件落盘后增量同步原生 FTS5 索引；失败仅记日志告警并入有界重试队列，绝不阻断保存流程。 */
export async function syncWikiFtsAfterWrite(
  projectPath: string | null | undefined,
  filePaths: readonly string[],
): Promise<void> {
  await syncWikiFtsBatch(projectPath, filePaths, "upsertWikiFtsNative", "[wiki-fts] 增量索引同步失败（不阻断保存）:")
}

/** 在 Wiki Markdown 文件删除/移出后增量清理原生 FTS5 索引；失败仅记日志告警并入有界重试队列，绝不阻断删除流程。 */
export async function syncWikiFtsAfterDelete(
  projectPath: string | null | undefined,
  filePaths: readonly string[],
): Promise<void> {
  await syncWikiFtsBatch(projectPath, filePaths, "deleteWikiFtsNative", "[wiki-fts] 增量索引删除失败（不阻断删除）:")
}

/** 查询当前待重试的 FTS 同步失败记录（可按 projectPath 过滤）。 */
export function getWikiFtsSyncFailures(projectPath?: string): WikiFtsSyncFailure[] {
  const normFilter = projectPath ? normalizeFtsProjectPath(projectPath) : undefined
  const out: WikiFtsSyncFailure[] = []
  for (const entry of failureQueue.values()) {
    if (normFilter && entry.projectPath !== normFilter) continue
    out.push({ ...entry })
  }
  return out
}

/** 读取 FTS 同步失败队列与恢复统计（可观测诊断快照）。 */
export function getWikiFtsSyncStats(): WikiFtsSyncStats {
  return {
    pendingFailureCount: failureQueue.size,
    maxQueueSize: MAX_FTS_FAILURE_QUEUE,
    totalFailuresRecorded,
    totalRecovered,
    evictedCount,
  }
}

/** 清理已记录的 FTS 同步失败队列（可按 projectPath 范围清理），返回清理条数。 */
export function clearWikiFtsSyncFailures(projectPath?: string): number {
  if (!projectPath) {
    const count = failureQueue.size
    failureQueue.clear()
    activeRetryScheduler?.warnedExhaustedKeys.clear()
    return count
  }
  const normFilter = normalizeFtsProjectPath(projectPath)
  let removed = 0
  for (const [key, entry] of failureQueue.entries()) {
    if (entry.projectPath === normFilter) {
      failureQueue.delete(key)
      activeRetryScheduler?.warnedExhaustedKeys.delete(key)
      removed += 1
    }
  }
  return removed
}

async function retryWikiFtsFailureEntries(
  entries: readonly WikiFtsSyncFailure[],
): Promise<{ attempted: number; succeeded: number }> {
  if (entries.length === 0) {
    return { attempted: 0, succeeded: 0 }
  }
  const recoveredBefore = totalRecovered
  const groups = new Map<string, { pp: string; op: WikiFtsSyncOp; files: string[] }>()
  for (const item of entries) {
    const groupKey = `${item.projectPath}\0${item.op}`
    let group = groups.get(groupKey)
    if (!group) {
      group = { pp: item.projectPath, op: item.op, files: [] }
      groups.set(groupKey, group)
    }
    group.files.push(item.filePath)
  }
  for (const group of groups.values()) {
    if (group.op === "upsertWikiFtsNative") {
      await syncWikiFtsAfterWrite(group.pp, group.files)
    } else {
      await syncWikiFtsAfterDelete(group.pp, group.files)
    }
  }
  const succeeded = Math.max(0, totalRecovered - recoveredBefore)
  return { attempted: entries.length, succeeded }
}

/** 对失败队列执行一次按 (projectPath, op) 分组的补偿重试，返回尝试、恢复与剩余数。 */
export async function retryFailedWikiFtsSync(
  projectPath?: string,
): Promise<{ attempted: number; succeeded: number; remaining: number }> {
  const snapshot = getWikiFtsSyncFailures(projectPath)
  if (snapshot.length === 0) {
    return { attempted: 0, succeeded: 0, remaining: 0 }
  }
  const { attempted, succeeded } = await retryWikiFtsFailureEntries(snapshot)
  const remaining = getWikiFtsSyncFailures(projectPath).length
  return { attempted, succeeded, remaining }
}

function unrefTimerIfSupported(timer: ReturnType<typeof setTimeout>): void {
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof (timer as { unref?: unknown }).unref === "function"
  ) {
    ;(timer as { unref: () => void }).unref()
  }
}

function warnNewlyExhaustedEntries(
  scheduler: ActiveRetryScheduler,
  entries: readonly WikiFtsSyncFailure[],
): void {
  for (const entry of entries) {
    if (
      entry.attempts >= scheduler.maxAttemptsPerEntry &&
      !scheduler.warnedExhaustedKeys.has(entry.key)
    ) {
      scheduler.warnedExhaustedKeys.add(entry.key)
      console.warn(
        `[wiki-fts] 自动补偿重试已达上限 (${entry.attempts}/${scheduler.maxAttemptsPerEntry})，已跳过 ${entry.filePath}，建议重建 FTS 索引`,
      )
    }
  }
}

function scheduleNextRetryTick(scheduler: ActiveRetryScheduler): void {
  if (scheduler.stopped || activeRetryScheduler?.id !== scheduler.id) return
  if (scheduler.timer !== null) {
    clearTimeout(scheduler.timer)
    scheduler.timer = null
  }
  const timer = setTimeout(() => {
    scheduler.timer = null
    void runRetrySchedulerCycle(scheduler).catch((err) => {
      console.warn("[wiki-fts] 自动补偿重试调度异常:", toErrorMessage(err))
    })
  }, scheduler.currentDelayMs)
  unrefTimerIfSupported(timer)
  scheduler.timer = timer
}

async function runRetrySchedulerCycle(scheduler: ActiveRetryScheduler): Promise<void> {
  if (scheduler.stopped || activeRetryScheduler?.id !== scheduler.id || scheduler.inFlight) {
    return
  }
  scheduler.inFlight = true
  try {
    const allEntries = getWikiFtsSyncFailures(scheduler.projectPath)
    warnNewlyExhaustedEntries(scheduler, allEntries)

    const retryable = allEntries.filter((entry) => entry.attempts < scheduler.maxAttemptsPerEntry)
    if (retryable.length === 0) {
      if (allEntries.length === 0) {
        scheduler.currentDelayMs = scheduler.baseIntervalMs
        scheduler.warnedExhaustedKeys.clear()
      }
      return
    }

    const result = await retryWikiFtsFailureEntries(retryable)
    const afterEntries = getWikiFtsSyncFailures(scheduler.projectPath)
    warnNewlyExhaustedEntries(scheduler, afterEntries)

    if (afterEntries.length === 0 || result.succeeded > 0) {
      scheduler.currentDelayMs = scheduler.baseIntervalMs
    } else {
      scheduler.currentDelayMs = Math.min(scheduler.currentDelayMs * 2, scheduler.maxBackoffMs)
    }
  } catch (err) {
    console.warn("[wiki-fts] 自动补偿重试周期执行失败:", toErrorMessage(err))
    scheduler.currentDelayMs = Math.min(scheduler.currentDelayMs * 2, scheduler.maxBackoffMs)
  } finally {
    scheduler.inFlight = false
    if (!scheduler.stopped && activeRetryScheduler?.id === scheduler.id) {
      scheduleNextRetryTick(scheduler)
    }
  }
}

/** 停止当前活跃的项目级 FTS 同步自动重试调度器（若存在）。 */
export function stopWikiFtsRetryScheduler(): void {
  const current = activeRetryScheduler
  if (!current) return
  current.stopped = true
  if (current.timer !== null) {
    clearTimeout(current.timer)
    current.timer = null
  }
  activeRetryScheduler = null
}

/**
 * 启动单活、项目作用域的有界指数退避 FTS 同步重试调度器。
 * 重复调用或切换项目时会先停止既有调度器；若当前项目已存在未达重试上限的失败项，
 * 会立即非阻塞触发一次补偿重试，并在无恢复时以 2x 指数退避直至上限。
 */
export function startWikiFtsRetryScheduler(
  projectPath: string,
  options?: WikiFtsRetrySchedulerOptions,
): () => void {
  stopWikiFtsRetryScheduler()

  const normalizedProject = normalizeFtsProjectPath(projectPath.trim())
  if (!normalizedProject) {
    return () => {}
  }

  const baseIntervalMs =
    typeof options?.baseIntervalMs === "number" &&
    Number.isFinite(options.baseIntervalMs) &&
    options.baseIntervalMs > 0
      ? Math.floor(options.baseIntervalMs)
      : DEFAULT_RETRY_BASE_INTERVAL_MS
  const rawMaxBackoff =
    typeof options?.maxBackoffMs === "number" &&
    Number.isFinite(options.maxBackoffMs) &&
    options.maxBackoffMs > 0
      ? Math.floor(options.maxBackoffMs)
      : DEFAULT_RETRY_MAX_BACKOFF_MS
  const maxBackoffMs = Math.max(baseIntervalMs, rawMaxBackoff)
  const maxAttemptsPerEntry =
    typeof options?.maxAttemptsPerEntry === "number" &&
    Number.isFinite(options.maxAttemptsPerEntry) &&
    options.maxAttemptsPerEntry >= 1
      ? Math.floor(options.maxAttemptsPerEntry)
      : DEFAULT_RETRY_MAX_ATTEMPTS

  const scheduler: ActiveRetryScheduler = {
    id: ++nextSchedulerId,
    projectPath: normalizedProject,
    baseIntervalMs,
    maxBackoffMs,
    maxAttemptsPerEntry,
    currentDelayMs: baseIntervalMs,
    timer: null,
    inFlight: false,
    stopped: false,
    warnedExhaustedKeys: new Set(),
  }
  activeRetryScheduler = scheduler

  const initialEntries = getWikiFtsSyncFailures(normalizedProject)
  const hasRetryable = initialEntries.some((entry) => entry.attempts < maxAttemptsPerEntry)
  if (hasRetryable) {
    void runRetrySchedulerCycle(scheduler).catch((err) => {
      console.warn("[wiki-fts] 首次自动补偿重试启动失败:", toErrorMessage(err))
    })
  } else {
    warnNewlyExhaustedEntries(scheduler, initialEntries)
    scheduleNextRetryTick(scheduler)
  }

  return () => {
    if (activeRetryScheduler?.id === scheduler.id) {
      stopWikiFtsRetryScheduler()
    }
  }
}
