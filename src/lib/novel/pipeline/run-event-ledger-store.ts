/**
 * run-event-ledger-store.ts — 波2-A 模块 18 接线：EB-4 运行事件账本持久化。
 *
 * 共识计划（hub `.workflow/tmp/consensus-plan-v1.md` 模块 18 + 波2-A）：
 *   - 数据归口三分类之「事件」归口：过程事件一律落 `.novel/run-events.jsonl`
 *     （append-only JSONL，每行一条 RunEvent），不写 status.json（状态归口）
 *     也不写 kb 产物（资产归口）；
 *   - 落盘复用 run-event-ledger.ts 的 zod strict + seq 严格单调 + eventId
 *     唯一校验（load 逐行 appendRunEvent 重建）；损坏行 fail-loud（含行号），
 *     绝不静默丢事件（账本是「门结果未落事件=未发生」的唯一证据源）；
 *   - fs 注入 DI（仿 canon-dual-write CanonDualWriteDeps 先例）：机械层在
 *     spec/离线环境注入内存 deps，Tauri 环境走 createFsRunEventLedgerStoreDeps。
 *
 * 单写者假设（与 saveNovelSessionStatus 同纪律）：v1 追加 = 读+原子写
 * （@/commands/fs 无 append 原语），写路径包 withProjectLock（锁键
 * run-events:<file path>）；跨进程并发写由上层串行调用保证。
 * Rust append IPC 为 additive 后续项，本契约不变。
 *
 * @license MIT © Niko Buddy
 */

import { createDirectory, fileExists, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import {
  RunEventLedgerError,
  appendRunEvent,
  appendRunEvents,
  createRunEventLedger,
  type RunEvent,
  type RunEventInput,
  type RunEventLedger,
} from "./run-event-ledger"
import { withProjectLock } from "../novel-locks"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"

// ============================================================================
// 路径与 DI
// ============================================================================

/** 运行事件账本文件名（`.novel/run-events.jsonl`）。 */
export const RUN_EVENTS_FILENAME = "run-events.jsonl"

/** 运行事件账本路径：`{projectPath}/.novel/run-events.jsonl`。 */
export function runEventsPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.novel/${RUN_EVENTS_FILENAME}`
}

/** 文件系统依赖（注入；spec/离线环境用内存 fake）。 */
export interface RunEventLedgerStoreDeps {
  /** 读账本全文；文件不存在 → null（不得抛错）。 */
  readText: (path: string) => Promise<string | null>
  /** 追加文本块（append-only 语义；调用方保证行尾换行）。 */
  appendText: (path: string, text: string) => Promise<void>
  /** 可选目录创建（首写前调用，缺省不建）。 */
  ensureDir?: (dir: string) => Promise<void>
  /**
   * 可选**锁内**追加：在项目锁内执行 buildChunk(现有全文) 并把返回块写盘。
   * 提供后 appendRunEventsToStore 的 seq/eventId 分配也在锁内完成——共识多模型
   * 并行写章节时不会两方拿到同一账本长度而撞 seq。
   */
  appendTextLocked?: (path: string, buildChunk: (existing: string) => string) => Promise<void>
}

async function readLedgerFileOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path)
  } catch (err) {
    if (isFileNotFoundError(err)) return null
    try {
      if (typeof fileExists === "function" && !(await fileExists(path))) return null
    } catch {
      // Fall through and fail-loud with original read error.
    }
    logger.warn("run-event-ledger", "Unexpected read error on ledger file", {
      path,
      error: toErrorMessage(err),
    })
    throw err
  }
}

/** 默认生产 deps：Tauri fs 直 invoke；追加 = withProjectLock 内读+原子写。 */
export function createFsRunEventLedgerStoreDeps(): RunEventLedgerStoreDeps {
  return {
    readText: async (path) => readLedgerFileOrNull(path),
    appendText: async (path, text) => {
      // 单写者假设 + 进程内互斥锁（锁键含文件路径，与 status 锁族键前缀区分）。
      await withProjectLock(`run-events:${path}`, async () => {
        const existing = (await readLedgerFileOrNull(path)) ?? ""
        await writeFileAtomic(path, existing + text)
      })
    },
    ensureDir: (dir) => createDirectory(dir),
    // 锁内读+分配 seq+写：并发写作时 seq/eventId 不会重号（单写者假设不再依赖调用方）。
    appendTextLocked: async (path, buildChunk) => {
      await withProjectLock(`run-events:${path}`, async () => {
        const existing = (await readLedgerFileOrNull(path)) ?? ""
        await writeFileAtomic(path, existing + buildChunk(existing))
      })
    },
  }
}

// ============================================================================
// 错误
// ============================================================================

/** 账本 store 错误（损坏行 fail-loud，含行号）。 */
export class RunEventLedgerStoreError extends RunEventLedgerError {
  constructor(message: string) {
    super(message)
    this.name = "RunEventLedgerStoreError"
  }
}

// ============================================================================
// 解析基线缓存（按路径缓存已校验不可变账本，追加只校验增量尾段）
// ============================================================================

interface LedgerBaselineCacheEntry {
  raw: string
  newlineCount: number
  ledger: RunEventLedger
}

const MAX_LEDGER_CACHE_ENTRIES = 32
const MAX_CACHED_RAW_CHARS = 16 * 1024 * 1024
const ledgerBaselineCache = new Map<string, LedgerBaselineCacheEntry>()

function countNewlines(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1
  }
  return count
}

function setLedgerBaselineCache(path: string, raw: string, ledger: RunEventLedger): void {
  if (raw.length > MAX_CACHED_RAW_CHARS) {
    ledgerBaselineCache.delete(path)
    return
  }
  ledgerBaselineCache.delete(path)
  ledgerBaselineCache.set(path, {
    raw,
    newlineCount: countNewlines(raw),
    ledger,
  })
  while (ledgerBaselineCache.size > MAX_LEDGER_CACHE_ENTRIES) {
    const oldest = ledgerBaselineCache.keys().next().value
    if (oldest === undefined) break
    ledgerBaselineCache.delete(oldest)
  }
}

/** 清理账本解析基线缓存（可按 projectPath 精确失效或全量清空）。 */
export function clearRunEventLedgerStoreCache(projectPath?: string): void {
  if (projectPath) {
    ledgerBaselineCache.delete(runEventsPath(projectPath))
    return
  }
  ledgerBaselineCache.clear()
}

// ============================================================================
// load（重建账本）
// ============================================================================

/**
 * 从磁盘重建账本：文件缺失/空 → 空账本；逐行（空行容忍，CRLF 归一）JSON
 * 解析 + RUN_EVENT_SCHEMA 校验 + appendRunEvent 逐条重建（seq 单调/eventId
 * 唯一复用账本校验）；损坏行抛 StoreError 含行号——不静默丢事件。
 */
function parseLedgerLines(
  text: string,
  baseLedger: RunEventLedger,
  startLineNumber: number,
): RunEventLedger {
  let ledger = baseLedger
  const lines = text.split("\n")
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.replace(/\r$/, "").trim() ?? ""
    if (line.length === 0) continue
    const lineNo = startLineNumber + i
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (err) {
      throw new RunEventLedgerStoreError(
        `run-events.jsonl 第 ${lineNo} 行非法 JSON（损坏行 fail-loud，不静默丢事件）: ${toErrorMessage(err)}`,
      )
    }
    try {
      ledger = appendRunEvent(ledger, parsed as RunEventInput)
    } catch (err) {
      throw new RunEventLedgerStoreError(
        `run-events.jsonl 第 ${lineNo} 行契约违反: ${toErrorMessage(err)}`,
      )
    }
  }
  return ledger
}

/** 全文 → 账本（缺失/空 → 空账本；损坏行 fail-loud 含行号）。load 与锁内追加共用同一解析。 */
function parseLedgerText(raw: string | null): RunEventLedger {
  if (raw === null || raw.length === 0) return createRunEventLedger()
  return parseLedgerLines(raw, createRunEventLedger(), 1)
}

/** 带基线缓存的全文解析：命中同文 O(1) 返回；纯尾部追加只校验新增行；外部篡改自动全量 fail-closed。 */
function parseLedgerTextCached(path: string, raw: string | null): RunEventLedger {
  if (raw === null || raw.length === 0) {
    ledgerBaselineCache.delete(path)
    return createRunEventLedger()
  }
  const cached = ledgerBaselineCache.get(path)
  if (cached) {
    if (cached.raw === raw) {
      return cached.ledger
    }
    if (
      raw.length > cached.raw.length &&
      cached.raw.endsWith("\n") &&
      raw.startsWith(cached.raw)
    ) {
      const suffix = raw.slice(cached.raw.length)
      try {
        const next = parseLedgerLines(suffix, cached.ledger, cached.newlineCount + 1)
        setLedgerBaselineCache(path, raw, next)
        return next
      } catch (err) {
        ledgerBaselineCache.delete(path)
        throw err
      }
    }
  }
  try {
    const ledger = parseLedgerText(raw)
    setLedgerBaselineCache(path, raw, ledger)
    return ledger
  } catch (err) {
    ledgerBaselineCache.delete(path)
    throw err
  }
}

export async function loadRunEventLedgerStore(
  deps: RunEventLedgerStoreDeps,
  projectPath: string,
): Promise<RunEventLedger> {
  const path = runEventsPath(projectPath)
  const raw = await deps.readText(path)
  return parseLedgerTextCached(path, raw)
}

// ============================================================================
// append（seq 由账本长度派生；eventId 缺省确定性派生）
// ============================================================================

/** 追加事件输入（seq 由账本长度派生；eventId 缺省 `${kind}:${seq}`）。 */
export type RunEventAppendInput = Omit<RunEventInput, "seq" | "eventId"> & { eventId?: string }

/** 单行序列化（JSON 单行 + 尾换行；事件字段均 JSON 安全类型）。 */
function serializeEventLine(event: RunEvent): string {
  return `${JSON.stringify(event)}\n`
}

/** 单条追加：load → seq=length → appendRunEvent 校验 → appendText 落盘。 */
export async function appendRunEventToStore(
  deps: RunEventLedgerStoreDeps,
  projectPath: string,
  event: RunEventAppendInput,
): Promise<RunEventLedger> {
  const path = runEventsPath(projectPath)
  const existingRaw = await deps.readText(path)
  const ledger = parseLedgerTextCached(path, existingRaw)
  const seq = ledger.events.length
  const eventId = event.eventId ?? `${event.kind}:${seq}`
  const next = appendRunEvent(ledger, { ...event, seq, eventId } as RunEventInput)
  const appended = next.events[next.events.length - 1] as RunEvent
  const line = serializeEventLine(appended)
  await persistAppend(deps, projectPath, line)
  setLedgerBaselineCache(path, (existingRaw ?? "") + line, next)
  return next
}

/** 批量追加：一次 load，seq 连续派生，单次落盘（半提交不落盘）。 */
export async function appendRunEventsToStore(
  deps: RunEventLedgerStoreDeps,
  projectPath: string,
  events: readonly RunEventAppendInput[],
): Promise<RunEventLedger> {
  const path = runEventsPath(projectPath)
  // 并发安全路径：seq/eventId 在**文件锁内**基于最新账本分配。
  // 共识多模型并行写章节时，若在锁外分配，两方会拿到同一长度 N 并写出重复
  // seq/eventId，下一次 load 直接抛错（首页证据区整页退成「未评估」）。
  if (deps.appendTextLocked) {
    if (deps.ensureDir) await deps.ensureDir(path.slice(0, path.lastIndexOf("/")))
    let committed = createRunEventLedger()
    let nextCachedRaw: string | null = null
    await deps.appendTextLocked(path, (existing) => {
      const base = parseLedgerTextCached(path, existing)
      const prepared: RunEventInput[] = []
      for (let i = 0; i < events.length; i += 1) {
        const event = events[i] as RunEventAppendInput
        const seq = base.events.length + prepared.length
        const eventId = event.eventId ?? `${event.kind}:${seq}`
        prepared.push({ ...event, seq, eventId } as RunEventInput)
      }
      const next = appendRunEvents(base, prepared)
      const chunk = next.events.slice(base.events.length).map(serializeEventLine).join("")
      committed = next
      nextCachedRaw = existing + chunk
      return chunk
    })
    if (nextCachedRaw !== null) {
      setLedgerBaselineCache(path, nextCachedRaw, committed)
    }
    return committed
  }
  const existingRaw = await deps.readText(path)
  const ledger = parseLedgerTextCached(path, existingRaw)
  const prepared: RunEventInput[] = []
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i] as RunEventAppendInput
    const seq = ledger.events.length + prepared.length
    const eventId = event.eventId ?? `${event.kind}:${seq}`
    prepared.push({ ...event, seq, eventId } as RunEventInput)
  }
  const next = appendRunEvents(ledger, prepared)
  const chunk = next.events
    .slice(ledger.events.length)
    .map((e) => `${JSON.stringify(e)}\n`)
    .join("")
  if (chunk.length > 0) {
    await persistAppend(deps, projectPath, chunk)
    setLedgerBaselineCache(path, (existingRaw ?? "") + chunk, next)
  }
  return next
}

/** 落盘（首次写前建目录；目录创建失败随 append 抛错——观测层不得假成功）。 */
async function persistAppend(
  deps: RunEventLedgerStoreDeps,
  projectPath: string,
  chunk: string,
): Promise<void> {
  const path = runEventsPath(projectPath)
  if (deps.ensureDir) {
    await deps.ensureDir(path.slice(0, path.lastIndexOf("/")))
  }
  await deps.appendText(path, chunk)
}