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

const MAX_FTS_FAILURE_QUEUE = 200
const WIKI_FTS_SYNC_CONCURRENCY = 12
const failureQueue = new Map<string, WikiFtsSyncFailure>()
let totalFailuresRecorded = 0
let totalRecovered = 0
let evictedCount = 0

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
    return count
  }
  const normFilter = normalizeFtsProjectPath(projectPath)
  let removed = 0
  for (const [key, entry] of failureQueue.entries()) {
    if (entry.projectPath === normFilter) {
      failureQueue.delete(key)
      removed += 1
    }
  }
  return removed
}

/** 对失败队列执行一次按 (projectPath, op) 分组的补偿重试，返回尝试、恢复与剩余数。 */
export async function retryFailedWikiFtsSync(
  projectPath?: string,
): Promise<{ attempted: number; succeeded: number; remaining: number }> {
  const snapshot = getWikiFtsSyncFailures(projectPath)
  if (snapshot.length === 0) {
    return { attempted: 0, succeeded: 0, remaining: 0 }
  }
  const recoveredBefore = totalRecovered
  const groups = new Map<string, { pp: string; op: WikiFtsSyncOp; files: string[] }>()
  for (const item of snapshot) {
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
  const remaining = getWikiFtsSyncFailures(projectPath).length
  return { attempted: snapshot.length, succeeded, remaining }
}
