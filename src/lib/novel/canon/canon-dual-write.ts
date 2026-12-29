/**
 * canon-dual-write.ts — Canon 影子双写编排（T15 / F-14）。
 * 1. `shadowWriteCanon`: 并行写旧 view 适配器 + 新 canon_store，随后 `reconcileCanon` / 多路投影对账。
 * 2. 写失败入 `.novel/canon-pending.jsonl`（digest 幂等 + 指数退避），由 `replayPendingQueue` 重放自愈。
 * 3. `retireAfterT5`: T18 过关且达 T+5 后由 canon_store 接管唯一正典源；纯控制零 LLM。
 */

import {
  canonGetRevision,
  canonLoadDivergenceTrace,
  canonSaveDivergenceTrace,
} from "@/commands/canon"
import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { splitJsonlLines, writeJsonlWithRotation, type JsonlRotationOptions } from "../jsonl-rotation"
import { normalizePath } from "@/lib/path-utils"
import { computeCheckpointDigestOf } from "../pipeline/checkpoint-digest"
import { twoPhaseReconcile } from "./canon-reconcile"
import {
  resolveCanonIndexMode,
  upsertCanonEntitiesWithEmbeddingDiagnostics,
  type CanonEntityEmbeddingDiagnostics,
  type CanonIndexMode,
} from "./canon-entity-embedding"
import { promoteBatch, type PromoteInput } from "../memory/promotion-bridge"
import type { EmbeddingConfig } from "@/types/app-config"
import { upsertChunkKgRefsNative, type ChunkKgRefInput } from "../context/wiki-fts-native"
import { isMissingFile } from "../chapter/chapter-ingest-utils"
import { canonicalLockKey, withProjectLock } from "../novel-locks"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  buildMultiWayProjectionAudit,
  embedEvidenceSpanInCanonPayload,
  locateEvidenceSpan,
  type EvidenceSpan,
  type MultiWayProjectionAuditLog,
} from "../review/projection-audit"
import type {
  CanonDualWriteDeps,
  CanonDualWriteOp,
  CanonEntityUpsertInput,
  CanonPendingRecord,
  CanonRetireState,
  CanonUpsertEntitiesOutcome,
  CanonWriteOutcome,
  ReplayPendingOptions,
  ReplayReport,
  ShadowWriteReport,
  WriteOutcome,
} from "./canon-dual-write-types"
import { canonStoreWriter, upsertCanonEntities } from "./canon-dual-write-store"

export { buildMultiWayProjectionAudit, locateEvidenceSpan, type EvidenceSpan, type MultiWayProjectionAuditLog }
export type {
  CanonCanonPayload, CanonDualWriteDeps, CanonDualWriteOp, CanonEntitySnapshotInput, CanonEntityUpsertInput,
  CanonEpisodeInput, CanonPendingRecord, CanonRetireState, CanonSupersedeRequestInput, CanonUpsertEntitiesOutcome,
  CanonWriteOutcome, PreWriteCandidateNewEdge, ReplayPendingOptions, ReplayReport, ShadowWriteReport,
  SupersedeInvokeResult, SupersedeResultShape, WriteOutcome,
} from "./canon-dual-write-types"
export {
  buildCanonEntitiesFromSnapshot, buildCanonEpisodeDto, buildCanonSupersedeRequestDto, canonStoreWriter,
  resolvePreWriteGateMode, resolvePriorEdgesForSupersede, sanitizeCanonWriteEdge, upsertCanonEntities,
} from "./canon-dual-write-store"

// ──────────────────────────────────────────────────────────────────────────
// canon revision 持久化 TS 侧预热（DEBT-20260820-13）
// ──────────────────────────────────────────────────────────────────────────

/**
 * 从 canon_store 持久化存储获取当前项目 canon revision。
 * 进程重启后调用，使 TS 侧缓存从持久化 revision 预热，避免缓存击穿。
 * 返回 `max_revision`（0 = 新库/无写入记录）；IPC/LanceDB 错误原样上抛，不伪装为 0。
 */
export async function getCanonRevision(projectPath: string): Promise<number> {
  const res = await canonGetRevision(projectPath)
  return res.max_revision
}

/**
 * TS 侧缓存预热：从持久化 revision 初始化缓存。
 * 在应用启动/项目打开时调用，确保缓存 revision 与持久化状态一致；
 * 查询失败时记录告警且不写入过时 0 值。
 *
 * @param projectPath 项目路径
 * @param setCacheRevision 设置缓存 revision 的回调（由缓存层实现）
 */
export async function warmCanonCacheFromRevision(
  projectPath: string,
  setCacheRevision: (rev: number) => void,
): Promise<void> {
  try {
    const rev = await getCanonRevision(projectPath)
    if (rev > 0) {
      setCacheRevision(rev)
    }
  } catch (err) {
    logger.warn("canon-dual-write", "warmCanonCacheFromRevision failed; skipping cache warm-up", {
      projectPath,
      error: toErrorMessage(err),
    })
  }
}

// ──────────────────────────────────────────────────────────────────────────
// divergence trace 持久化（DEBT-20260820-15b 偿还：差异留痕写入 canon_store）
// ──────────────────────────────────────────────────────────────────────────

/**
 * 将 divergence trace JSON 持久化到 canon_store meta 表。
 * twoPhaseReconcile 告警后调用，确保差异留痕可供后续审计/诊断查询。
 * 与 revision 使用独立键（canon_divergence_trace），互不覆盖。
 */
export async function saveDivergenceTrace(
  projectPath: string,
  traceJson: string,
): Promise<void> {
  try {
    await canonSaveDivergenceTrace(projectPath, traceJson)
  } catch (err) {
    // divergence trace 是非致命审计操作，写入失败不阻断主流程
    console.warn("[canon] saveDivergenceTrace failed (non-fatal):", toErrorMessage(err))
  }
}

/**
 * 55 号设计 W2-2 (54⑤ 收尾): 读取 divergence trace JSON (读路径)。
 * 不存在或不可读时返回空字符串 (与 save 对称的审计读接口)。
 */
export async function loadDivergenceTrace(projectPath: string): Promise<string> {
  try {
    return await canonLoadDivergenceTrace(projectPath)
  } catch (err) {
    console.warn("[canon] loadDivergenceTrace failed (non-fatal):", toErrorMessage(err))
    return ""
  }
}

// ──────────────────────────────────────────────────────────────────────────
// 退避常量（指数退避 + 封顶）
// ──────────────────────────────────────────────────────────────────────────

/** 退避基值（首次失败后 nextRetryAt = now + BASE）。 */
export const BACKOFF_BASE_MS = 1000
/** 退避因子（指数 2）。 */
export const BACKOFF_FACTOR = 2
/** 退避封顶（5 分钟；超过后不再增长，防止无限膨胀）。 */
export const BACKOFF_MAX_MS = 5 * 60 * 1000
/** W1-5：待写队列高水线上限；超过后将最老溢出记录转入死信队列。 */
export const MAX_PENDING_QUEUE = 500
/** W1-5：单条待写记录最大重试次数；超过后隔离至 `.novel/canon-deadletter.jsonl`。 */
const DEFAULT_MAX_PENDING_RETRIES = 8

/**
 * 计算第 `attempts` 次失败后的退避间隔（毫秒）：`BASE * FACTOR^(attempts-1)`，封顶 `BACKOFF_MAX_MS`。
 * `attempts <= 1` 一律按 1 处理（首次失败取 BASE）。
 */
export function computeBackoffMs(attempts: number): number {
  const a = Math.max(1, attempts)
  const delay = BACKOFF_BASE_MS * Math.pow(BACKOFF_FACTOR, a - 1)
  return Math.min(delay, BACKOFF_MAX_MS)
}

// ──────────────────────────────────────────────────────────────────────────
// 运行期队列路径（ADR-16：每项目 `.novel/`）
// ──────────────────────────────────────────────────────────────────────────

/** 待写队列运行期路径：`{projectPath}/.novel/canon-pending.jsonl`。 */
export function canonPendingQueuePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.novel/canon-pending.jsonl`
}

/** W1-5：死信队列路径：`<projectPath>/.novel/canon-deadletter.jsonl`。 */
export function canonDeadletterPath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.novel/canon-deadletter.jsonl`
}

/**
 * W1-5：计算增量记忆巩固安全水线：
 * `min(newestCommittedTxnTime, oldestPendingQueueTxnTime - 1)`，
 * 防止异步待写记录尚未落盘时被巩固游标越过而永久跳过。
 */
export function computeConsolidationWatermark(
  newestCommittedTxnTime: number,
  pendingQueue: readonly Pick<CanonPendingRecord, "createdAt">[],
): number {
  let oldestPending = Number.POSITIVE_INFINITY
  for (const rec of pendingQueue) {
    if (typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) && rec.createdAt < oldestPending) {
      oldestPending = rec.createdAt
    }
  }
  if (!Number.isFinite(oldestPending)) return newestCommittedTxnTime
  return Math.min(newestCommittedTxnTime, oldestPending - 1)
}

type DeadletterEntry = CanonPendingRecord & { deadLetterReason: string; deadLetteredAt: number }

async function appendDeadletterRecords(
  projectPath: string,
  records: readonly DeadletterEntry[],
  customWriter?: (deadletterPath: string, lines: string[]) => Promise<void>,
): Promise<void> {
  if (records.length === 0) return
  const pp = normalizePath(projectPath)
  const filePath = canonDeadletterPath(pp)
  const freshLines = records.map((r) => JSON.stringify(r))
  if (customWriter) {
    await customWriter(filePath, freshLines)
    return
  }
  let existingLines: string[] = []
  try {
    const raw = await readFile(filePath)
    if (typeof raw === "string" && raw.length > 0) existingLines = splitJsonlLines(raw)
  } catch (err) {
    if (!(await isQueueFileMissing(filePath, err))) {
      logger.warn("canon-dual-write", "Failed to read existing canon deadletter log before append", {
        filePath,
        error: toErrorMessage(err),
      })
    }
  }
  await createDirectory(`${pp}/.novel`).catch((err) => {
    logger.warn("canon-dual-write", "ensure .novel dir before deadletter write failed", {
      error: toErrorMessage(err),
    })
  })
  await writeJsonlWithRotation({
    filePath,
    archiveDir: `${pp}/.novel/archive`,
    stem: "canon-deadletter",
    lines: [...existingLines, ...freshLines],
  })
}

function enforcePendingHighWatermark(
  records: CanonPendingRecord[],
  now: number,
  maxPending: number = MAX_PENDING_QUEUE,
): { kept: CanonPendingRecord[]; overflow: DeadletterEntry[] } {
  if (records.length <= maxPending) return { kept: records, overflow: [] }
  const sorted = [...records].sort((a, b) => a.createdAt - b.createdAt || a.digest.localeCompare(b.digest))
  const overflow = sorted.slice(0, sorted.length - maxPending).map((r) => ({
    ...r,
    deadLetterReason: "pending_queue_high_watermark_overflow",
    deadLetteredAt: now,
  }))
  const overflowDigests = new Set(overflow.map((r) => r.digest))
  return { kept: records.filter((r) => !overflowDigests.has(r.digest)), overflow }
}

function classifyReplayOutcomes(
  toReplay: readonly CanonPendingRecord[],
  replayOutcomes: readonly CanonWriteOutcome[],
  now: number,
  maxRetries: number,
): {
  succeededDigests: Set<string>
  deadLetteredDigests: Set<string>
  deadLetterRecords: DeadletterEntry[]
  rescheduledByDigest: Map<string, CanonPendingRecord>
} {
  const succeededDigests = new Set<string>()
  const deadLetteredDigests = new Set<string>()
  const deadLetterRecords: DeadletterEntry[] = []
  const rescheduledByDigest = new Map<string, CanonPendingRecord>()
  for (let i = 0; i < toReplay.length; i++) {
    const rec = toReplay[i]!
    const outcome = replayOutcomes[i]!
    if (outcome.consistent) {
      succeededDigests.add(rec.digest)
      continue
    }
    const nextRec = reschedule(rec, now)
    if (nextRec.attempts > maxRetries) {
      deadLetteredDigests.add(rec.digest)
      deadLetterRecords.push({
        ...nextRec,
        deadLetterReason: `max_retries_exceeded:${maxRetries}`,
        deadLetteredAt: now,
      })
    } else {
      rescheduledByDigest.set(rec.digest, nextRec)
    }
  }
  return { succeededDigests, deadLetteredDigests, deadLetterRecords, rescheduledByDigest }
}

/** 取路径父目录（供 `createDirectory` 确保 `.novel/` 存在）。导出用于可测性。 */
export function parentDir(p: string): string {
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"))
  return idx < 0 ? "." : p.slice(0, idx)
}

/**
 * M2-03：队列 / legacy JSONL 读错误分类——仅文件真正缺失（ENOENT 或
 * `isMissingFile` 复核为缺失）返回 true；权限/IO/锁等非缺失错误必须 fail-closed
 * 上抛，绝不视为空文件而覆写清零队列。
 */
async function isQueueFileMissing(filePath: string, err: unknown): Promise<boolean> {
  if (/\bENOENT\b/i.test(toErrorMessage(err))) return true
  return isMissingFile(filePath, err)
}

/**
 * 旧 snapshot-derived view 写适配器（真实投影写回，DEBT-20260820-15 偿还）。
 * 将 T16 双写钩子产生的 `{ kind: "snapshot_fact", chapterNumber, fact }` 负载
 * 写入 `.novel/canon-legacy.jsonl` 文件（每行包含章节号、事实文本、时间戳），
 * 作为旧 view 的持久化投影。与 T16 `buildCanonDualWriteOps` 的输入契约对齐：
 * 接受 `{ kind: "snapshot_fact", chapterNumber, fact }` 格式的负载。
 *
 * 返回 `WriteOutcome` 保证与 `canonStoreWriter` 同契约、可被 `safeWrite` 统一包裹。
 * 写失败（如权限/磁盘满）返回 `{ ok: false, error }`，不中断双写编排。
 */
function isSnapshotFactPayload(
  payload: unknown,
): payload is { kind: "snapshot_fact"; chapterNumber: number; fact: string } {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { kind?: unknown }).kind === "snapshot_fact"
  )
}

/**
 * Phase 3 Wave 3C：`.novel/canon-legacy/canon-legacy.jsonl` 强制轮转默认预算
 * （单活跃文件 <= 256 KB，最多保留 3 份归档，防止长篇项目无界膨胀）。
 */
export const CANON_LEGACY_ROTATION_DEFAULTS: Readonly<Required<Pick<JsonlRotationOptions, "maxBytes" | "maxArchives">>> = {
  maxBytes: 256 * 1024,
  maxArchives: 3,
}

/**
 * 批量写旧 snapshot-derived view（`.novel/canon-legacy/canon-legacy.jsonl`）。
 * 仅处理 `kind === "snapshot_fact"` 负载（其余负载 0 磁盘 IO 直接返回 ok）；
 * 存在待写项时仅获取 `canon-legacy:${pp}` 锁一次、执行一次 `createDirectory` +
 * 一次 `readFile`（保留 `isQueueFileMissing` fail-closed 守卫）+ 一次 `writeJsonlWithRotation`
 * （默认 256 KB 轮转 + 保留 3 份归档），消除逐条重写导致的 O(N^2) 放大与无界增长。
 */
export async function snapshotLegacyBatchWriter(
  projectPath: string,
  payloads: unknown[],
  rotationOptions?: JsonlRotationOptions,
): Promise<WriteOutcome[]> {
  if (payloads.length === 0) return []
  const factIndices: number[] = []
  const factPayloads: Array<{ chapterNumber: number; fact: string }> = []
  for (let i = 0; i < payloads.length; i++) {
    const p = payloads[i]
    if (isSnapshotFactPayload(p)) {
      factIndices.push(i)
      factPayloads.push({ chapterNumber: p.chapterNumber, fact: p.fact })
    }
  }
  const outcomes: WriteOutcome[] = payloads.map(() => ({ ok: true }))
  if (factPayloads.length === 0) {
    return outcomes
  }
  try {
    const pp = normalizePath(projectPath)
    const legacyDir = `${pp}/.novel/canon-legacy`
    const legacyPath = `${legacyDir}/canon-legacy.jsonl`
    await withProjectLock(`canon-legacy:${pp}`, async () => {
      await createDirectory(legacyDir)
      const writtenAt = Date.now()
      const newLines = factPayloads.map((p) =>
        JSON.stringify({ chapterNumber: p.chapterNumber, fact: p.fact, writtenAt }),
      )
      // 追加写入：先读现有内容，一次追加全部新行，超阈原子轮转归档；非缺失读错 fail-closed 上抛
      let existing = ""
      try {
        existing = await readFile(legacyPath)
      } catch (err) {
        if (!(await isQueueFileMissing(legacyPath, err))) {
          throw err
        }
      }
      await writeJsonlWithRotation({
        filePath: legacyPath,
        archiveDir: `${pp}/.novel/archive`,
        stem: "canon-legacy",
        lines: [...splitJsonlLines(existing), ...newLines],
        ensureActiveDir: false,
        ...CANON_LEGACY_ROTATION_DEFAULTS,
        ...rotationOptions,
      })
    })
    return outcomes
  } catch (err) {
    const failed: WriteOutcome = { ok: false, error: toErrorMessage(err) }
    for (const idx of factIndices) {
      outcomes[idx] = failed
    }
    return outcomes
  }
}

export async function snapshotLegacyWriter(
  projectPath: string,
  payload: unknown,
): Promise<WriteOutcome> {
  const [outcome] = await snapshotLegacyBatchWriter(projectPath, [payload])
  return outcome ?? { ok: true }
}

/** Issue #148：`upsertCanonEntitiesDetailed` 的扩展返回结构（携带真实嵌入与诚实 `indexMode` 诊断）。 */
export type CanonUpsertEntitiesDetailedOutcome = CanonUpsertEntitiesOutcome & CanonEntityEmbeddingDiagnostics

/** Issue #148：经 `enrichCanonEntitiesWithEmbeddingsDetailed` 补全实体向量后再入库并透出诊断。 */
export function upsertCanonEntitiesDetailed(
  projectPath: string,
  entities: CanonEntityUpsertInput[],
  options?: { embeddingConfig?: EmbeddingConfig; offlineMode?: boolean },
): Promise<CanonUpsertEntitiesDetailedOutcome> {
  return upsertCanonEntitiesWithEmbeddingDiagnostics(projectPath, entities, upsertCanonEntities, options)
}

/**
 * 默认双写依赖：真实 IPC + 真实 fs 原子写（运行期使用）。
 * `queueRead` 仅在文件缺失时返回空串（视为空队列），其他 IO/权限错误 fail-closed 上抛；
 * `queueWrite` 先确保 `.novel/` 目录再原子写，保证崩溃中途中途写不损坏队列
 * （与 projection-status-ledger 同契约）。
 */
export function defaultCanonDualWriteDeps(): CanonDualWriteDeps {
  return {
    writeLegacy: snapshotLegacyWriter,
    writeLegacyBatch: snapshotLegacyBatchWriter,
    writeCanon: canonStoreWriter,
    upsertEntities: upsertCanonEntitiesDetailed,
    queueRead: async (queuePath: string): Promise<string> => {
      try {
        return await readFile(queuePath)
      } catch (err) {
        if (await isQueueFileMissing(queuePath, err)) return ""
        throw err
      }
    },
    queueWrite: async (queuePath: string, contents: string): Promise<void> => {
      await createDirectory(parentDir(queuePath))
      await writeFileAtomic(queuePath, contents)
    },
  }
}

// ──────────────────────────────────────────────────────────────────────────
// 内部：安全写（吞掉适配器抛错 → WriteOutcome）
// ──────────────────────────────────────────────────────────────────────────

async function safeWrite<P>(
  fn: (projectPath: string, payload: P) => Promise<WriteOutcome>,
  projectPath: string,
  payload: P,
): Promise<WriteOutcome> {
  try {
    return await fn(projectPath, payload)
  } catch (err) {
    return { ok: false, error: toErrorMessage(err) }
  }
}

async function safeWriteLegacyBatch(
  fn: (projectPath: string, payloads: unknown[]) => Promise<WriteOutcome[]>,
  projectPath: string,
  payloads: unknown[],
): Promise<WriteOutcome[]> {
  try {
    const outcomes = await fn(projectPath, payloads)
    return payloads.map(
      (_, idx) => outcomes[idx] ?? { ok: false, error: "legacy batch outcome missing" },
    )
  } catch (err) {
    const failed: WriteOutcome = { ok: false, error: toErrorMessage(err) }
    return payloads.map(() => failed)
  }
}

// ──────────────────────────────────────────────────────────────────────────
// 单次双写尝试（并行写两侧 + 计算 digest）
// ──────────────────────────────────────────────────────────────────────────

/**
 * 对一个操作并行写旧 view + 新 canon，返回带 digest 的结果。
 * digest 优先用 `op.digest`，否则按 `op.content ?? op.canonPayload` 派生 SHA-256（T07 幂等键）。
 * 任一适配器抛错都被 `safeWrite` 转换为 `ok:false` 的 `WriteOutcome`，不中断编排。
 */
export async function attemptDualWrite(
  deps: CanonDualWriteDeps,
  projectPath: string,
  op: CanonDualWriteOp,
): Promise<CanonWriteOutcome> {
  const digest = op.digest ?? (await computeCheckpointDigestOf(op.content ?? op.canonPayload))
  const [legacy, canon] = await Promise.all([
    safeWrite(deps.writeLegacy, projectPath, op.legacyPayload),
    safeWrite(deps.writeCanon, projectPath, op.canonPayload),
  ])
  return {
    digest,
    legacy,
    canon,
    consistent: legacy.ok && canon.ok,
    ...(op.evidenceSpan ? { evidenceSpan: op.evidenceSpan } : {}),
  }
}

/** 为双写操作附加章节段落级原文偏移溯源 `evidenceSpan`。 */
export function attachEvidenceSpanToOp(
  op: CanonDualWriteOp,
  chapterText: string,
  chapterNumber: number,
  snippetHint?: string,
): CanonDualWriteOp {
  const hint = snippetHint ?? (op.canonPayload.kind === "episode" ? op.canonPayload.episode.summary : undefined)
  if (!hint) return op
  const span = locateEvidenceSpan(chapterText, hint, chapterNumber)
  return span ? { ...op, canonPayload: embedEvidenceSpanInCanonPayload(op.canonPayload, span), evidenceSpan: span } : op
}

const CANON_EPISODE_WRITE_CONCURRENCY = 8

async function runBoundedRange<T>(
  start: number,
  end: number,
  concurrency: number,
  out: T[],
  worker: (idx: number) => Promise<T>,
): Promise<void> {
  let cursor = start
  const workers = Math.min(concurrency, end - start)
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < end) {
        const idx = cursor
        cursor += 1
        out[idx] = await worker(idx)
      }
    }),
  )
}

/**
 * 批量双写：当 `deps.writeLegacyBatch` 注入时，将整批旧 view 写合并为单次原子批写；
 * 连续的幂等 `episode` 写操作采用受控并发（concurrency=8）消除串行 IPC 瀑布，
 * 任何 `supersede` / `supersede_by_digest` 写操作严格充当顺序栅栏逐条执行以保持写前门与覆盖顺序语义；
 * 未注入 `writeLegacyBatch` 时沿相同分段并发/栅栏纪律执行 `attemptDualWrite`。
 */
async function executeDualWriteBatch(
  deps: CanonDualWriteDeps,
  projectPath: string,
  ops: CanonDualWriteOp[],
): Promise<CanonWriteOutcome[]> {
  if (ops.length === 0) return []
  if (!deps.writeLegacyBatch) {
    const outcomes = new Array<CanonWriteOutcome>(ops.length)
    let i = 0
    while (i < ops.length) {
      if (ops[i]!.canonPayload.kind === "episode") {
        let j = i + 1
        while (j < ops.length && ops[j]!.canonPayload.kind === "episode") j += 1
        await runBoundedRange(i, j, CANON_EPISODE_WRITE_CONCURRENCY, outcomes, (idx) =>
          attemptDualWrite(deps, projectPath, ops[idx]!),
        )
        i = j
      } else {
        outcomes[i] = await attemptDualWrite(deps, projectPath, ops[i]!)
        i += 1
      }
    }
    return outcomes
  }
  const digests = await Promise.all(
    ops.map((op) => Promise.resolve(op.digest ?? computeCheckpointDigestOf(op.content ?? op.canonPayload))),
  )
  const legacyPromise = safeWriteLegacyBatch(
    deps.writeLegacyBatch,
    projectPath,
    ops.map((op) => op.legacyPayload),
  )
  const canonOutcomes = new Array<WriteOutcome>(ops.length)
  let i = 0
  while (i < ops.length) {
    if (ops[i]!.canonPayload.kind === "episode") {
      let j = i + 1
      while (j < ops.length && ops[j]!.canonPayload.kind === "episode") j += 1
      await runBoundedRange(i, j, CANON_EPISODE_WRITE_CONCURRENCY, canonOutcomes, (idx) =>
        safeWrite(deps.writeCanon, projectPath, ops[idx]!.canonPayload),
      )
      i = j
    } else {
      canonOutcomes[i] = await safeWrite(deps.writeCanon, projectPath, ops[i]!.canonPayload)
      i += 1
    }
  }
  const legacyOutcomes = await legacyPromise
  return ops.map((op, idx) => {
    const legacy = legacyOutcomes[idx]!
    const canon = canonOutcomes[idx]!
    return {
      digest: digests[idx]!,
      legacy,
      canon,
      consistent: legacy.ok && canon.ok,
      ...(op.evidenceSpan ? { evidenceSpan: op.evidenceSpan } : {}),
    }
  })
}

// ──────────────────────────────────────────────────────────────────────────
// 对账（reconcile）
// ──────────────────────────────────────────────────────────────────────────

/**
 * 单对 outcome 对账：成功/失败原因。
 */
export function reconcileCanon(
  legacy: WriteOutcome,
  canon: WriteOutcome,
): { consistent: boolean; divergences: string[] } {
  const divergences: string[] = []
  if (!legacy.ok) divergences.push(`legacy_write_failed:${legacy.error ?? "unknown"}`)
  if (!canon.ok) divergences.push(`canon_write_failed:${canon.error ?? "unknown"}`)
  return { consistent: divergences.length === 0, divergences }
}

/**
 * 批量结果对账：汇总所有不一致项的 digest + 原因。
 * T17 将在本结果基础上做两阶段重放补齐 + 差异告警（不静默吞差异）。
 */
export function reconcileOutcomes(results: CanonWriteOutcome[]): {
  consistent: boolean
  divergences: { digest: string; reasons: string[] }[]
} {
  const divergences = results
    .filter((r) => !r.consistent)
    .map((r) => {
      const reasons: string[] = []
      if (!r.legacy.ok) reasons.push(`legacy:${r.legacy.error ?? "unknown"}`)
      if (!r.canon.ok) reasons.push(`canon:${r.canon.error ?? "unknown"}`)
      return { digest: r.digest, reasons }
    })
  return { consistent: divergences.length === 0, divergences }
}

// ──────────────────────────────────────────────────────────────────────────
// 持久待写队列 IO（JSONL，digest 幂等）
// ──────────────────────────────────────────────────────────────────────────

/** 单行序列化。 */
function serializeRecord(rec: CanonPendingRecord): string {
  return JSON.stringify(rec)
}

/**
 * 读待写队列：解析 JSONL，跳过空行与畸形行（容错，绝不让坏行阻断重放）。
 * 仅当 `queueRead` 报错为文件缺失（ENOENT / `isMissingFile`）时返回 `[]`；
 * 其他 IO/权限错误 fail-closed 原样上抛，绝不清零覆盖待写队列。
 */
export async function loadPendingQueue(
  deps: CanonDualWriteDeps,
  queuePath: string,
): Promise<CanonPendingRecord[]> {
  let raw: string
  try {
    raw = await deps.queueRead(queuePath)
  } catch (err) {
    if (await isQueueFileMissing(queuePath, err)) return []
    throw err
  }
  if (!raw) return []
  const out: CanonPendingRecord[] = []
  for (const line of raw.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as CanonPendingRecord
      if (parsed && typeof parsed.digest === "string") out.push(parsed)
    } catch (err) {
      // 畸形行：记诊断并跳过（容错，不阻断合法记录重放）
      logger.warn("canon-dual-write", "Skipping malformed pending queue line", {
        queuePath,
        error: toErrorMessage(err),
      })
    }
  }
  return out
}

/**
 * 写待写队列：JSONL，末尾换行（空队列写空串）。
 */
export async function savePendingQueue(
  deps: CanonDualWriteDeps,
  queuePath: string,
  records: CanonPendingRecord[],
): Promise<void> {
  const contents = records.map(serializeRecord).join("\n") + (records.length ? "\n" : "")
  await deps.queueWrite(queuePath, contents)
}

/**
 * 合并待写队列（digest 幂等）：把 `incoming` 并入 `existing`。
 * 同 digest 已存在 → 保留既有退避调度（attempts/nextRetryAt），仅刷新负载 + 错误；
 * 不存在 → 追加。返回按首次出现顺序去重后的记录集。
 */
export function mergePending(
  existing: CanonPendingRecord[],
  incoming: CanonPendingRecord[],
): CanonPendingRecord[] {
  const byDigest = new Map<string, CanonPendingRecord>()
  for (const r of existing) byDigest.set(r.digest, r)
  for (const r of incoming) {
    const prev = byDigest.get(r.digest)
    if (prev) {
      byDigest.set(r.digest, {
        ...prev,
        legacyPayload: r.legacyPayload,
        canonPayload: r.canonPayload,
        lastError: r.lastError,
      })
    } else {
      byDigest.set(r.digest, r)
    }
  }
  return [...byDigest.values()]
}

/** 由失败结果构造待写记录（首次失败：attempts=1，nextRetryAt=now+BASE）。 */
export function buildPendingRecord(
  outcome: CanonWriteOutcome,
  op: CanonDualWriteOp,
  now: number,
): CanonPendingRecord {
  const reasons: string[] = []
  if (!outcome.legacy.ok) reasons.push(`legacy:${outcome.legacy.error ?? "unknown"}`)
  if (!outcome.canon.ok) reasons.push(`canon:${outcome.canon.error ?? "unknown"}`)
  return {
    digest: outcome.digest,
    createdAt: now,
    attempts: 1,
    nextRetryAt: now + computeBackoffMs(1),
    lastError: reasons.join("; "),
    legacyPayload: op.legacyPayload,
    canonPayload: op.canonPayload,
  }
}

/** 重放失败后重新退避调度（attempts+1，nextRetryAt=now+退避封顶）。 */
export function reschedule(rec: CanonPendingRecord, now: number): CanonPendingRecord {
  const attempts = rec.attempts + 1
  return {
    ...rec,
    attempts,
    nextRetryAt: now + computeBackoffMs(attempts),
  }
}

// ──────────────────────────────────────────────────────────────────────────
// 编排入口
// ──────────────────────────────────────────────────────────────────────────

/**
 * 影子双写编排：逐操作并行双写 + 对账；任一失败落入持久待写队列（digest 去重 + 退避封顶）。
 *
 * - 全部成功 → 不入队，对账一致。
 * - 部分失败 → 失败项并入既有队列（按 `.novel/canon-pending.jsonl` 持久化）后返回。
 * - 返回每操作结果与对账报告，供 T16 调用点与 T17 reconcile 使用。
 *
 * @param deps 双写依赖（默认见 `defaultCanonDualWriteDeps`）。
 * @param projectPath 项目路径（亦作 canon DB 路径与队列父目录）。
 * @param ops 双写操作集。
 * @param now 当前时间（epoch ms），用于退避调度与入队时间戳。
 */
async function enqueueIncomingWithHighWatermark(
  deps: CanonDualWriteDeps,
  pp: string,
  queuePath: string,
  incoming: CanonPendingRecord[],
  now: number,
): Promise<number> {
  if (incoming.length === 0) return 0
  let overflowDeadLettered = 0
  await withProjectLock(`canon-pending:${pp}`, async () => {
    const existing = await loadPendingQueue(deps, queuePath)
    const merged = mergePending(existing, incoming)
    const { kept, overflow } = enforcePendingHighWatermark(merged, now)
    if (overflow.length > 0) {
      overflowDeadLettered = overflow.length
      await appendDeadletterRecords(pp, overflow)
    }
    await savePendingQueue(deps, queuePath, kept)
  })
  return overflowDeadLettered
}

/** W2-1: 从已提交双写操作提取 `chunk_kg_refs` 血缘行（纯函数，无 IO）。 */
export function buildChunkKgRefsFromDualWriteOps(ops: readonly CanonDualWriteOp[]): ChunkKgRefInput[] {
  const refs: ChunkKgRefInput[] = []
  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i]!
    if (op.canonPayload.kind !== "episode") continue
    const ep = op.canonPayload.episode
    const chapterNum = Number(ep.chapter_number)
    if (!Number.isInteger(chapterNum) || chapterNum < 1) continue
    const pad3 = String(chapterNum).padStart(3, "0")
    const docRelPath = `chapters/chapter-${pad3}.md`
    const chunkId = op.digest ? `ch${pad3}:${op.digest.slice(0, 12)}` : `ch${pad3}:op-${i}`
    const entityId = typeof ep.entity_id === "string" && ep.entity_id.trim() ? ep.entity_id.trim() : null
    const edgeId = typeof ep.id === "string" && ep.id.trim() ? ep.id.trim() : null
    if (!entityId && !edgeId) continue
    refs.push({ chunkId, docRelPath, chapterNum, entityId, edgeId })
  }
  return refs
}

/** W2-1: 非致命同步双写血缘至 SQLite `chunk_kg_refs`（非 Tauri 环境自动 no-op）。 */
export async function syncChunkKgRefsFromDualWriteOps(
  projectPath: string,
  ops: readonly CanonDualWriteOp[],
  consistent = true,
): Promise<void> {
  if (!consistent) return
  const refs = buildChunkKgRefsFromDualWriteOps(ops)
  if (refs.length === 0) return
  await upsertChunkKgRefsNative(projectPath, refs)
}

export interface ShadowWriteCanonOptions {
  /** 显式传入的向量/FTS 索引模式（如来自 enrichCanonEntitiesWithEmbeddingsDetailed）。 */
  indexMode?: CanonIndexMode
  indexModeReason?: string
  indexModeWarning?: string
  /** 可选：用于自动推导诚实 indexMode。 */
  embeddingConfig?: EmbeddingConfig
  offlineMode?: boolean
}

export type ShadowWriteCanonReport = ShadowWriteReport & {
  indexMode: CanonIndexMode
  indexModeReason?: string
  indexModeWarning?: string
}

/** Issue #93：诚实推导本次双写的索引模式，禁止向量关闭/未配置时伪装 full vector 成功。 */
export function resolveShadowWriteIndexMode(
  ops: readonly CanonDualWriteOp[],
  options?: ShadowWriteCanonOptions,
): { indexMode: CanonIndexMode; indexModeReason?: string; indexModeWarning?: string } {
  if (options?.indexMode) {
    return {
      indexMode: options.indexMode,
      ...(options.indexModeReason ? { indexModeReason: options.indexModeReason } : {}),
      ...(options.indexModeWarning ? { indexModeWarning: options.indexModeWarning } : {}),
    }
  }
  if (ops.length === 0) {
    return { indexMode: "skipped", indexModeReason: "no_ops" }
  }
  if (options?.embeddingConfig !== undefined || options?.offlineMode !== undefined) {
    const resolved = resolveCanonIndexMode({
      embeddingConfig: options.embeddingConfig,
      offlineMode: options.offlineMode,
      totalCount: ops.length,
      embeddedCount: options.embeddingConfig?.enabled && !options.offlineMode ? ops.length : 0,
    })
    return {
      indexMode: resolved.indexMode,
      ...(resolved.reason ? { indexModeReason: resolved.reason } : {}),
      ...(resolved.warning ? { indexModeWarning: resolved.warning } : {}),
    }
  }
  return {
    indexMode: "fts_only",
    indexModeReason: "embedding_unconfigured",
    indexModeWarning: "未传入向量嵌入状态，默认按 FTS-only 索引模式记账，不伪造全量向量成功。",
  }
}

function buildCanonDualWritePromoteInputs(
  projectPath: string,
  ops: readonly CanonDualWriteOp[],
  results: readonly CanonWriteOutcome[],
  replayedDigests: ReadonlySet<string>,
  effectiveRevision: number,
  indexInfo: { indexMode: CanonIndexMode; indexModeReason?: string },
): PromoteInput[] {
  const promoteInputs: PromoteInput[] = []
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!
    const outcome = results[i]!
    const settled = outcome.consistent || replayedDigests.has(outcome.digest)
    if (!settled || op.canonPayload.kind !== "episode") continue
    const ep = op.canonPayload.episode
    const chapterId = typeof ep.entity_id === "string" ? ep.entity_id : `ch${ep.chapter_number}`
    const parsedChapter = Number(ep.chapter_number)
    if (!Number.isFinite(parsedChapter) || !Number.isInteger(parsedChapter) || parsedChapter < 1) {
      logger.warn(
        "promotion-bridge",
        `canon-dual-write promote skipped: invalid chapter_number=${JSON.stringify(ep.chapter_number)} (chapterId=${chapterId})`,
      )
      continue
    }
    const resolvedDigest = op.digest ?? outcome.digest
    const episodeEntity =
      typeof ep.id === "string" && ep.id.trim().length > 0
        ? ep.id.trim()
        : (resolvedDigest ? `ch${parsedChapter}-ep-${resolvedDigest.slice(0, 12)}` : chapterId)
    promoteInputs.push({
      channel: "canon-dual-write",
      projectPath,
      chapterId,
      chapterNumber: parsedChapter,
      revision: effectiveRevision,
      entity: episodeEntity,
      gateContext: { isFinalChapter: true, dualWriteConsistent: true },
      contentDigestPrefix: resolvedDigest ? resolvedDigest.slice(0, 16) : undefined,
      indexMode: indexInfo.indexMode,
      ...(indexInfo.indexModeReason ? { indexModeReason: indexInfo.indexModeReason } : {}),
    })
  }
  return promoteInputs
}

export async function shadowWriteCanon(
  deps: CanonDualWriteDeps,
  projectPath: string,
  ops: CanonDualWriteOp[],
  now: number,
  /** E-05 (C-4/C-6): 晋升通道接线。缺省 undefined = 不晋升（向后兼容）。 */
  promoteChannel?: "canon-dual-write",
  /** R3-M01: 透传自 ChapterSnapshot.revision（缺省 1，保既有单测向后兼容）。 */
  snapshotRevision?: number,
  /** Issue #93: 诚实索引模式与嵌入降级透传（缺省按 fts_only 诚实记账）。 */
  options?: ShadowWriteCanonOptions,
): Promise<ShadowWriteCanonReport> {
  const pp = normalizePath(projectPath)
  const queuePath = canonPendingQueuePath(pp)
  const indexInfo = resolveShadowWriteIndexMode(ops, options)
  const results: CanonWriteOutcome[] = await executeDualWriteBatch(deps, projectPath, ops)
  const incoming: CanonPendingRecord[] = []
  for (let i = 0; i < ops.length; i++) {
    const outcome = results[i]!
    const op = ops[i]!
    // pre_write_block 是写前 L1 硬冲突拦截，绝不入 .novel/canon-pending.jsonl 重试队列
    if (!outcome.consistent && outcome.canon.gate !== "pre_write_block") {
      incoming.push(buildPendingRecord(outcome, op, now))
    }
  }
  const overflowDeadLettered = await enqueueIncomingWithHighWatermark(
    deps,
    pp,
    queuePath,
    incoming,
    now,
  )
  const reconcile = await twoPhaseReconcile(deps, projectPath, results, now)
  if (promoteChannel === "canon-dual-write" && reconcile.finalConsistent) {
    const replayedDigests = new Set(reconcile.replayedDigests)
    const effectiveRevision =
      typeof snapshotRevision === "number" &&
      Number.isInteger(snapshotRevision) &&
      snapshotRevision >= 1
        ? snapshotRevision
        : 1
    const promoteInputs = buildCanonDualWritePromoteInputs(
      projectPath,
      ops,
      results,
      replayedDigests,
      effectiveRevision,
      indexInfo,
    )
    if (promoteInputs.length > 0) {
      try {
        await promoteBatch(promoteInputs)
      } catch (err) {
        logger.warn(
          "promotion-bridge",
          `canon-dual-write promote failed (non-fatal): ${toErrorMessage(err)}`,
        )
      }
    }
  }
  await syncChunkKgRefsFromDualWriteOps(pp, ops, reconcile.finalConsistent)
  return {
    written: results.filter((r) => r.consistent).length,
    queued: incoming.length,
    ...(overflowDeadLettered > 0 ? { overflowDeadLettered } : {}),
    results,
    reconcile: {
      consistent: reconcile.finalConsistent,
      divergences: reconcile.finalDivergences.map((d) => ({
        digest: d.digest,
        reasons: d.reasons,
      })),
    },
    projectionAudit: buildMultiWayProjectionAudit({ projectPath: pp, timestamp: now, outcomes: results }),
    indexMode: indexInfo.indexMode,
    ...(indexInfo.indexModeReason ? { indexModeReason: indexInfo.indexModeReason } : {}),
    ...(indexInfo.indexModeWarning ? { indexModeWarning: indexInfo.indexModeWarning } : {}),
  }
}

/**
 * 进程内正在重放中的 digest 集合（按归一项目键分桶）。
 * 配合 `canon-pending:${pp}` 短临界区锁，避免 Phase B 锁外重放期间并发
 * `replayPendingQueue` 重复认领同一 digest。
 */
const inFlightReplayDigests = new Map<string, Set<string>>()

function pendingPayloadSignature(
  rec: Pick<CanonPendingRecord, "legacyPayload" | "canonPayload">,
): string {
  return JSON.stringify([rec.legacyPayload ?? null, rec.canonPayload])
}

/**
 * 按序重放持久待写队列（重启 / 下次 ingest / twoPhaseReconcile 调用）：
 * 三段无嵌套锁实现（严守 novel-locks 单锁单临界区铁律，`canon-pending` 绝不与
 * `canon-legacy` 嵌套持锁）：
 *   - Phase A（持 `canon-pending:${pp}` 锁）：读队列，跳过 in-flight 与未到期且无豁免项，
 *     认领待重放项并登记进 `inFlightReplayDigests`。
 *   - Phase B（锁外）：对认领项执行 `attemptDualWrite`，记录成功或 `reschedule(rec, now)`。
 *   - Phase C（持 `canon-pending:${pp}` 锁）：重读最新队列并合并（保留并发新写入与新 payload，
 *     出队成功且未被覆写的已认领项，更新失败项退避），落盘写回；`finally` 必释放 in-flight。
 *
 * 返回重放统计（total/succeeded/rescheduled/skipped/remaining）。
 */
export async function replayPendingQueue(
  deps: CanonDualWriteDeps,
  projectPath: string,
  now: number,
  options?: ReplayPendingOptions,
): Promise<ReplayReport> {
  const pp = normalizePath(projectPath)
  const queuePath = canonPendingQueuePath(pp)
  const lockKey = `canon-pending:${pp}`
  const projectKey = canonicalLockKey(pp)

  // Phase A（持 canon-pending 锁）：加载队列并认领待重放项
  let total = 0
  let skipped = 0
  const toReplay: CanonPendingRecord[] = []
  const claimedSignatures = new Map<string, string>()

  const nothingToReplay = await withProjectLock(lockKey, async () => {
    const queue = await loadPendingQueue(deps, queuePath)
    total = queue.length
    let inFlight = inFlightReplayDigests.get(projectKey)
    for (const rec of queue) {
      if (inFlight?.has(rec.digest)) {
        skipped += 1
        continue
      }
      const bypassInitialBackoff = Boolean(
        options?.immediateDigests?.has(rec.digest) && rec.attempts <= 1,
      )
      if (rec.nextRetryAt > now && !bypassInitialBackoff) {
        skipped += 1
        continue
      }
      if (!inFlight) {
        inFlight = new Set<string>()
        inFlightReplayDigests.set(projectKey, inFlight)
      }
      inFlight.add(rec.digest)
      toReplay.push(rec)
      claimedSignatures.set(rec.digest, pendingPayloadSignature(rec))
    }
    if (toReplay.length === 0) {
      // R2-REV-002: 无待重放项且未修改队列时直接返回，避免平白落盘空 .novel/canon-pending.jsonl。
      return true
    }
    return false
  })

  if (nothingToReplay) {
    return {
      total,
      succeeded: 0,
      rescheduled: 0,
      skipped,
      remaining: total,
    }
  }

  let succeeded = 0
  let rescheduled = 0
  let deadLettered = 0
  let remainingCount = 0
  const maxRetries =
    typeof options?.maxRetries === "number" && Number.isFinite(options.maxRetries) && options.maxRetries >= 1
      ? Math.floor(options.maxRetries)
      : DEFAULT_MAX_PENDING_RETRIES

  try {
    // Phase B（锁外）：执行双写（toReplay.length > 1 且有 writeLegacyBatch 时合并为一次 legacy 原子写，
    // 仍严格按序写 canon 并保持无嵌套锁纪律）
    const replayOps: CanonDualWriteOp[] = toReplay.map((rec) => ({
      digest: rec.digest,
      legacyPayload: rec.legacyPayload,
      canonPayload: rec.canonPayload,
    }))
    let replayOutcomes: CanonWriteOutcome[]
    if (deps.writeLegacyBatch && replayOps.length > 1) {
      replayOutcomes = await executeDualWriteBatch(deps, projectPath, replayOps)
    } else {
      replayOutcomes = []
      for (const op of replayOps) {
        replayOutcomes.push(await attemptDualWrite(deps, projectPath, op))
      }
    }
    const classified = classifyReplayOutcomes(toReplay, replayOutcomes, now, maxRetries)
    succeeded = classified.succeededDigests.size
    rescheduled = classified.rescheduledByDigest.size
    deadLettered = classified.deadLetteredDigests.size
    if (classified.deadLetterRecords.length > 0) {
      await appendDeadletterRecords(pp, classified.deadLetterRecords, options?.deadletterWriter)
    }

    // Phase C（持 canon-pending 锁）：重读最新队列并合并，保留并发新写入与新 payload
    remainingCount = await withProjectLock(lockKey, async () => {
      const latest = await loadPendingQueue(deps, queuePath)
      const mergedRemaining: CanonPendingRecord[] = []
      for (const rec of latest) {
        const claimedSig = claimedSignatures.get(rec.digest)
        if (claimedSig === undefined) {
          mergedRemaining.push(rec)
          continue
        }
        const overwritten = pendingPayloadSignature(rec) !== claimedSig
        if (classified.succeededDigests.has(rec.digest) || classified.deadLetteredDigests.has(rec.digest)) {
          if (overwritten) mergedRemaining.push(rec)
          continue
        }
        const nextRec = classified.rescheduledByDigest.get(rec.digest)
        if (nextRec) {
          mergedRemaining.push(
            overwritten
              ? {
                  ...rec,
                  attempts: Math.max(rec.attempts, nextRec.attempts),
                  nextRetryAt: Math.max(rec.nextRetryAt, nextRec.nextRetryAt),
                }
              : nextRec,
          )
          continue
        }
        mergedRemaining.push(rec)
      }
      await savePendingQueue(deps, queuePath, mergedRemaining)
      return mergedRemaining.length
    })
  } finally {
    const inFlight = inFlightReplayDigests.get(projectKey)
    if (inFlight) {
      for (const rec of toReplay) {
        inFlight.delete(rec.digest)
      }
      if (inFlight.size === 0) {
        inFlightReplayDigests.delete(projectKey)
      }
    }
  }

  return {
    total,
    succeeded,
    rescheduled,
    ...(deadLettered > 0 ? { deadLettered } : {}),
    skipped,
    remaining: remainingCount,
  }
}

// ──────────────────────────────────────────────────────────────────────────
// T+5 退役检查（ADR-26 §2/§3）
// ──────────────────────────────────────────────────────────────────────────

/**
 * T+5 退役判定：T18 垂直切片硬门通过（t18PassedAt 非 null）且当前章达
 * `baselineChapter + (tPlusChapters ?? 5)` 后，`canon_store` 取代旧 view 成为唯一正典源。
 * 未过 T18 → 维持双写对账态（返回 false）。
 */
export function retireAfterT5(state: CanonRetireState): boolean {
  if (state.t18PassedAt == null) return false
  const tPlus = state.tPlusChapters ?? 5
  return state.currentChapter >= state.baselineChapter + tPlus
}
