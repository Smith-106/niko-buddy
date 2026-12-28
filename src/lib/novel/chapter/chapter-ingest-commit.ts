/**
 * chapter-ingest (A) 波拆分第 2 步：快照提交段。
 *
 * 承载 `ingestChapter` 的**提交点**（commit-then-project 的 commit 部分）：
 *   实体链接/校验 → 快照落盘 → 章节摄取产物 → facts-store
 *   接线 → canon 影子双写钩子。
 *
 * 设计约束（只搬不改）：
 *   - 两个非致命 `try/catch`（校验失败、facts-store 写入）的
 *     **吞错边界与日志文案零变化**。它们的存在是既有契约：任何一环失败都不得
 *     阻断提交点，否则「章已摄取但快照未落盘」的中间态会变成不可恢复。
 *   - 提交顺序不可调换：`saveSnapshot` 先于 `saveChapterIngestOutput`，两者都
 *     先于 facts-store 与 canon 双写。
 *
 * `runCanonDualWriteHook` 由调用方注入（它定义在母模块，直接 import 会造成
 * 运行时循环依赖），签名与母模块导出一致。
 */
import { readFile, writeFileAtomic } from "@/commands/fs"
import { logger, toErrorMessage } from "@/lib/utils"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
import { clearTemporalFactsCache } from "../context/context-engine"
import {
  linkSnapshotEntities,
  validateCanonConflicts,
  validateEntityReferences,
} from "./chapter-ingest-entity-validation"
import { parseCanonFactTriple, parseFactsSubject } from "./chapter-ingest-utils"
import type { FactRecord, FactsFileShape } from "../canon/facts-store"
import { runTruthAuthorityCheck } from "../kernel/truth-authority-adapter"
import {
  archiveSnapshotJson,
  isMissingFile,
  readSnapshotForReplacement,
  saveChapterIngestOutput,
  saveSnapshot,
  withSnapshotWriteLock,
} from "./chapter-ingest-snapshot-io"
import { materializeNextCurrentSnapshot } from "./chapter-ingest-history"
import { withProjectLock } from "../novel-locks"
import type { EmbeddingConfig } from "@/types/app-config"
import type { CanonDualWriteDeps, ShadowWriteReport } from "../canon/canon-dual-write"
import type { ChapterSnapshot } from "./chapter-ingest"

/**
 * 本次 ingest 实际读到章节源（仅局部/内部传递；`originalContent` 绝不进入
 * 对外 receipt 或日志）。`readPath` 是 ingestChapter 自己的 chapterPath 实参，
 * 即 resolveIngestTarget 传给它 readFile 的同一个字符串。
 */
export interface IngestSourceRead extends IngestSourceBinding {
  originalContent: string
  /** 仅内部传递给双写偏移定位（绝不进入 sourceBinding 或对外 receipt）。 */
  body?: string
}

/** 可发布的无正文源引用（receipt / sourceBinding 的唯一形态）。 */
export interface IngestSourceBinding {
  readPath: string
  chapterNumber: number
  /** 完整 parsed.body 原始字符串的 SHA-256（无 trim/slice/规范化）。 */
  bodySha256: string
  /** 完整章节文件 content 原始字符串的 SHA-256。 */
  contentSha256: string
}

/**
 * 本次实际 Canon 双写 outcome（原 report/跳过/失败原样透传）。
 * `skipped` 只表示未发生 canon 写；`completed` 携带既有 ShadowWriteReport。
 */
export type CanonDualWriteOutcome =
  | { status: "skipped"; reason: "no_deps" | "not_eligible" | "no_facts" }
  | { status: "completed"; report: ShadowWriteReport }
  | { status: "failed"; reason: string }

/**
 * 提取提交点的瞬时 receipt：绑定本次读到的源、saver 实际序列化的 normalized
 * snapshot 身份/JSON SHA 与同一调用的 Canon outcome。不含正文文本。
 */
export interface IngestCommitReceipt {
  readPath: string
  chapterNumber: number
  bodySha256: string
  contentSha256: string
  /** saver 写盘对象的 snapshotId（取自 ensureSnapshotIdentity）。 */
  snapshotIdAtExtractionCommit: string | null
  /** snapshot 自身 revision（≠ 正文 revision，≠ Canon IPC max_revision）。 */
  snapshotRevisionAtExtractionCommit: number | null
  /** 与 saver 实际 JSON 写入同样序列化的 normalized snapshot 的 SHA-256。 */
  snapshotJsonSha256AtExtractionCommit: string
  canonOutcome: CanonDualWriteOutcome
}

/**
 * 提交点的 discriminated 结果：成功只有 `committed`，拒绝三分支只携带无正文的
 * `sourceReadRef`（未捕获源时为 null），绝不携带 snapshot/Canon 字段。
 */
export type CommitIngestSnapshotResult =
  | {
      status: "committed"
      /** saver 实际返回并序列化落盘的 normalized snapshot（identity 已就位）。 */
      snapshot: ChapterSnapshot
      canonOutcome: CanonDualWriteOutcome
      /** 本次提交实际绑定的源；legacy 无 sourceRead 调用为 null（不等于已绑定）。 */
      sourceBinding: IngestSourceBinding | null
      /** 成功 receipt；legacy 无 sourceRead 调用为 null。 */
      receipt: IngestCommitReceipt | null
      /** facts.json 读写失败标志（仅 committed 携带；拒绝分支无此字段）。 */
      factsStoreFailed: boolean
      /** Issue #93：本次同步在 facts.json 中闭合/取代的旧事实条数（可选，默认省略或 0）。 */
      factsSupersededCount?: number
    }
  | { status: "source_changed"; sourceReadRef: IngestSourceBinding | null }
  | { status: "source_unavailable"; sourceReadRef: IngestSourceBinding | null; reason: string }
  | { status: "cancelled"; sourceReadRef: IngestSourceBinding | null }

export interface CommitIngestSnapshotParams {
  /** 显式单章再摄取的唯一正式源复核（写锁内最早执行；undefined = 跳过）。 */
  verifySourceIdentity?: () => Promise<void>
  /** saveSnapshot+saveChapterIngestOutput 失败的持久化记账（调用方实现重试策略；undefined = 不记）。 */
  /** 显式再摄取在写入当前快照前先持久化待完成状态。 */
  onPersistenceStart?: () => Promise<void>
  onPersistenceFailure?: (error: string) => Promise<void>
  pp: string
  snapshot: ChapterSnapshot
  /** 章节 frontmatter（canon 双写资格判定与标题提取）。 */
  fm: Record<string, unknown>
  /** canon 双写依赖（缺省 = 空操作）。 */
  canonDualWriteDeps?: CanonDualWriteDeps
  /**
   * canon 影子双写钩子。由母模块注入以避免 `chapter-ingest` ↔ 本模块的
   * 运行时循环依赖；语义与母模块导出的 `runCanonDualWriteHook` 完全一致。
   */
  runCanonDualWriteHook: (
    deps: CanonDualWriteDeps | undefined,
    projectPath: string,
    fm: Record<string, unknown>,
    snapshot: ChapterSnapshot,
    now: number,
    chapterText?: string,
    hookOptions?: { embeddingConfig?: EmbeddingConfig },
  ) => Promise<CanonDualWriteOutcome>
  /**
   * 本次实际读取的章节源（生产 ingest 必须传入）。缺省 = 既有 leaf 直调兼容
   * 路径：不去读第二遍源、sourceBinding/receipt 为 null。
   */
  sourceRead?: IngestSourceRead
  /** 同一 AbortSignal（提交前取消检查用；缺省 = 无取消语义）。 */
  signal?: AbortSignal
  /** 可选：仅当 enabled 为 true 时透传给双写实体向量化。 */
  embeddingConfig?: EmbeddingConfig
}

/** 内部源观察值 → 可发布的无正文引用。 */
function toSourceBinding(sourceRead: IngestSourceRead): IngestSourceBinding {
  return {
    readPath: sourceRead.readPath,
    chapterNumber: sourceRead.chapterNumber,
    bodySha256: sourceRead.bodySha256,
    contentSha256: sourceRead.contentSha256,
  }
}

function invokeCanonDualWriteHook(params: CommitIngestSnapshotParams, committedSnapshot: ChapterSnapshot) {
  const chapterText = params.sourceRead ? (params.sourceRead.body ?? params.sourceRead.originalContent) : undefined
  const tailArgs: [chapterText?: string, hookOptions?: { embeddingConfig?: EmbeddingConfig }] =
    params.embeddingConfig?.enabled
      ? [chapterText, { embeddingConfig: params.embeddingConfig }]
      : params.sourceRead ? [chapterText] : []
  return params.runCanonDualWriteHook(params.canonDualWriteDeps, params.pp, params.fm, committedSnapshot, Date.now(), ...tailArgs)
}

async function runCommitSnapshotValidation(
  pp: string,
  snapshot: ChapterSnapshot,
  chapterContent?: string,
): Promise<void> {
  try {
    const linkWarnings = await linkSnapshotEntities(pp, snapshot)
    const entityWarnings = await validateEntityReferences(pp, snapshot)
    const canonWarnings = chapterContent !== undefined
      ? await validateCanonConflicts(pp, snapshot, { chapterContent })
      : await validateCanonConflicts(pp, snapshot)
    // 48号报告 §六-① truth-authority 生产接线（孤儿激活）:
    // validateCanonConflicts 后、runCanonDualWriteHook 前插入纯机械冲突检测。
    // 冲突转 NovelReviewResult[] 追加到 validationWarnings（可见不阻断 Track A 门控）。
    // 纯函数零 IO/LLM，失败不阻断主 ingest（与外层 try/catch 安全网一致）。
    const truthAuthorityWarnings = runTruthAuthorityCheck(snapshot)
    snapshot.validationWarnings = [...linkWarnings, ...entityWarnings, ...canonWarnings, ...truthAuthorityWarnings]
    snapshot.entityIsNew = snapshot.entityIsNew || {}
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("Chapter Ingest", "Validation failed", { error: detail })
    // DEF-034: 校验阶段抛错时严禁把 validationWarnings 清空为 [] 落盘伪造“零冲突”，显式落盘 validation_failed 告警。
    snapshot.validationWarnings = [
      {
        type: "validation_failed",
        message: `章节实体/正史校验异常（未完成冲突核验）：${detail}`,
      },
    ]
    snapshot.entityIsNew = {}
  }
}

interface ParsedFactEntry {
  subject: string
  predicate: string
  object: string
  structured: boolean
}

function parseIngestFactEntry(rawFact: string, chapterId: string): ParsedFactEntry {
  const triple = parseCanonFactTriple(rawFact, chapterId)
  if (triple.predicate !== "world_fact") {
    return {
      subject: triple.sourceId,
      predicate: triple.predicate,
      object: triple.targetId,
      structured: true,
    }
  }
  return {
    subject: parseFactsSubject(rawFact),
    predicate: "状态",
    object: rawFact,
    structured: false,
  }
}

function matchesPriorActiveFactForSupersede(
  fact: FactRecord,
  incoming: ParsedFactEntry,
  chapterNumber: number,
  chapterId: string,
): boolean {
  if (fact.expired_at !== undefined || fact.invalid_at !== undefined) return false
  if (fact.valid_at >= chapterNumber) return false
  if (fact.subject === incoming.subject && fact.predicate === incoming.predicate) {
    return fact.object !== incoming.object
  }
  // 兼容存量 legacy 行（predicate === "状态"，object 为原始整句）：反解析三元组以闭合旧状态
  if (fact.predicate === "状态") {
    const legacyTriple = parseCanonFactTriple(fact.object, chapterId)
    if (
      legacyTriple.predicate !== "world_fact" &&
      legacyTriple.sourceId === incoming.subject &&
      legacyTriple.predicate === incoming.predicate
    ) {
      return legacyTriple.targetId !== incoming.object
    }
  }
  return false
}

function applyChapterFactsToStore(
  factsState: FactsFileShape,
  chapterNumber: number,
  chapterId: string,
  canonFacts: readonly string[],
  ops: {
    addFact: typeof import("../canon/facts-store").addFact
    supersedeFacts: typeof import("../canon/facts-store").supersedeFacts
  },
): { next: FactsFileShape; factIds: Set<string>; superseded: number } {
  const source = "chapter-ingest newCanonFacts"
  let next = factsState
  const factIds = new Set<string>()
  let superseded = 0

  for (const rawFact of canonFacts) {
    const parsed = parseIngestFactEntry(rawFact, chapterId)
    const legacySubject = parseFactsSubject(rawFact)
    const existing = next.facts.find(
      (f) =>
        f.source === source &&
        f.valid_at === chapterNumber &&
        ((f.subject === parsed.subject && f.predicate === parsed.predicate && f.object === parsed.object) ||
          (f.subject === legacySubject && f.predicate === "状态" && f.object === rawFact)),
    )
    if (existing) {
      factIds.add(existing.id)
      continue
    }
    if (next.next_id >= Number.MAX_SAFE_INTEGER || next.facts.some((f) => f.id === `fact-${next.next_id}`)) {
      throw new Error("Invalid facts.json store; refusing to overwrite.")
    }
    const priorConflictIds = parsed.structured
      ? next.facts
          .filter((f) => matchesPriorActiveFactForSupersede(f, parsed, chapterNumber, chapterId))
          .map((f) => f.id)
      : []
    if (priorConflictIds.length > 0) {
      next = ops.supersedeFacts(
        next,
        priorConflictIds,
        { subject: parsed.subject, predicate: parsed.predicate, object: parsed.object, valid_at: chapterNumber, source },
        chapterNumber,
      )
      superseded += priorConflictIds.length
    } else {
      next = ops.addFact(next, {
        subject: parsed.subject,
        predicate: parsed.predicate,
        object: parsed.object,
        valid_at: chapterNumber,
        source,
      })
    }
    factIds.add(next.facts[next.facts.length - 1]!.id)
  }

  return { next, factIds, superseded }
}

async function syncSnapshotToFactsStore(
  pp: string,
  committedSnapshot: ChapterSnapshot,
): Promise<{ failed: boolean; superseded: number }> {
  // 54 号设计 ③: facts-store 接线 (graphiti Fact 契约吸收)。
  // Issue #93: 结构化三元组事实跨章冲突时调用 supersedeFacts 闭合旧事实（invalid_at + supersededBy）。
  try {
    const { emptyFactsFile, loadFactsFile, saveFactsFile, addFact, supersedeFacts, recordEpisode } =
      await import("../canon/facts-store")
    const factsPath = `${pp}/.novel/facts.json`
    const canonFacts = committedSnapshot.newCanonFacts ?? []
    let supersededTotal = 0
    await withProjectLock(`facts:${pp}`, async () => {
      let raw: string | undefined
      try {
        raw = await readFile(factsPath)
      } catch (err) {
        if (!(await isMissingFile(factsPath, err))) {
          throw err
        }
        // ISS-20260709-025 PAT-IM2: 记诊断（首次建表为预期路径，warn 弱提示），控制流不变。
        logger.warn("Chapter Ingest", "facts file missing, rebuild empty (non-fatal)", { error: toErrorMessage(err) })
      }
      const factsState = raw === undefined ? emptyFactsFile() : loadFactsFile(raw, { strict: true })
      if (canonFacts.length > 0) {
        const applied = applyChapterFactsToStore(
          factsState,
          committedSnapshot.chapterNumber,
          committedSnapshot.chapterId,
          canonFacts,
          { addFact, supersedeFacts },
        )
        supersededTotal = applied.superseded
        const previousIds = new Set(factsState.episodes.find((e) => e.chapter === committedSnapshot.chapterNumber)?.fact_ids)
        if (applied.next !== factsState || [...applied.factIds].some((id) => !previousIds.has(id))) {
          const added = applied.next.facts.length - factsState.facts.length
          const finalState = recordEpisode(applied.next, committedSnapshot.chapterNumber, [...applied.factIds])
          await writeFileAtomic(factsPath, saveFactsFile(finalState))
          clearTemporalFactsCache(pp)
          logger.info(
            "Chapter Ingest",
            `facts-store ADD ${added} facts, SUPERSEDE ${supersededTotal} facts (chapter ${committedSnapshot.chapterNumber})`,
          )
        }
      }
    })
    return { failed: false, superseded: supersededTotal }
  } catch (err) {
    logger.warn("Chapter Ingest", "facts-store write skipped", {
      error: toErrorMessage(err),
    })
    return { failed: true, superseded: 0 }
  }
}

/**
 * 提交一章的摄取结果。归档/快照/产物写入失败向上抛出；校验与
 * facts-store 仍非致命（降级为 warn + factsStoreFailed 标志）。
 *
 * 源守卫（仅 sourceRead 存在时）：实体校验结束后、saveSnapshot 之前对**同一**
 * readPath 读一次完整内容，与本次提取实际使用的 originalContent 严格相等才提交。
 * 该检查在 validation 的非致命 catch 之外——changed/unavailable/cancelled 都是
 * 本次提交的明确拒绝，不会降级成警告后继续落盘。
 */
export async function commitIngestSnapshot(params: CommitIngestSnapshotParams): Promise<CommitIngestSnapshotResult> {
  const { pp, snapshot, fm, sourceRead, signal, verifySourceIdentity, onPersistenceStart, onPersistenceFailure } = params
  const sourceReadRef = sourceRead ? toSourceBinding(sourceRead) : null
  const chapterContent = sourceRead ? (sourceRead.body ?? sourceRead.originalContent) : undefined
  await runCommitSnapshotValidation(pp, snapshot, chapterContent)

  // 提交前源守卫：锁内同路径完整内容严格比对 + 同一 AbortSignal 检查。
  // 仅覆盖本次章节提取提交；不含之后 syncSnapshotToMemory、跨进程 CAS 或 ABA。
  const checkSource = async (): Promise<Exclude<CommitIngestSnapshotResult, { status: "committed" }> | null> => {
    if (!sourceRead) return null
    let currentContent: string
    try {
      currentContent = await readFile(sourceRead.readPath, { exactUtf8: true })
    } catch (err) {
      logger.warn("Chapter Ingest", "Pre-commit source read failed (rejecting this commit)", {
        path: sourceRead.readPath,
        error: toErrorMessage(err),
      })
      return { status: "source_unavailable", sourceReadRef, reason: toErrorMessage(err) }
    }
    if (currentContent !== sourceRead.originalContent) {
      logger.warn("Chapter Ingest", "Chapter source changed before commit (rejecting this commit)", {
        path: sourceRead.readPath,
      })
      return { status: "source_changed", sourceReadRef }
    }
    if (signal?.aborted) {
      return { status: "cancelled", sourceReadRef }
    }
    return null
  }

  // 章级写锁临界区：严格读当前 → 源守卫 → 归档旧当前（全字段 + isHistorical）→
  // 源守卫二次 → 物化下一 revision → saveSnapshot → 摄取产物。锁内任一失败
  // 直接传播（归档失败 = 旧 current 原样保留，不写新快照）。
  const persisted = await withSnapshotWriteLock(pp, snapshot.chapterNumber, async () => {
    await verifySourceIdentity?.()
    const current = await readSnapshotForReplacement(pp, snapshot.chapterNumber)
    const rejected = await checkSource()
    if (rejected) return rejected
    if (current) {
      await archiveSnapshotJson(pp, snapshot.chapterNumber, JSON.stringify({ ...JSON.parse(current.raw), isHistorical: true }, null, 2))
      const afterArchive = await checkSource()
      if (afterArchive) return afterArchive
    }
    // revision/identity 只信盘上既有 current，绝不接受 LLM 提取对象上的身份字段。
    const candidate = sourceRead
      ? { ...snapshot, sourceType: "chapter" as const, sourceSequence: snapshot.chapterNumber, revision: undefined, snapshotId: undefined, supersedes: undefined, isHistorical: false, memorySyncedAt: undefined }
      : snapshot
    if (onPersistenceStart) {
      await onPersistenceStart()
      const rejectedAfterReservation = await checkSource()
      if (rejectedAfterReservation) {
        await onPersistenceFailure?.(rejectedAfterReservation.status)
        return rejectedAfterReservation
      }
    }
    let committed: ChapterSnapshot
    try {
      committed = await saveSnapshot(pp, current ? materializeNextCurrentSnapshot(candidate, current.snapshot) : candidate)
      await saveChapterIngestOutput(pp, committed, buildIngestOutputOptions(fm.title, sourceRead))
    } catch (error) {
      await onPersistenceFailure?.(toErrorMessage(error))
      throw error
    }
    return { status: "saved" as const, snapshot: committed }
  })
  if (persisted.status !== "saved") return persisted
  // saver 返回**它实际序列化落盘**的 normalized snapshot；提交点内部的 output/
  // Canon/receipt 共用这一个值（snapshot JSON 可能含 extraction 时不存在的新身份）。
  const committedSnapshot = persisted.snapshot

  const factsSync = await syncSnapshotToFactsStore(pp, committedSnapshot)
  const factsStoreFailed = factsSync.failed

  // T16 / F-14: canon 影子双写钩子（仅 final/accepted 章触发，deps 缺省空操作）。
  // reject 先于双写断言：draft 章提前 return（not_final）不触达此处。
  const canonOutcome = await invokeCanonDualWriteHook(params, committedSnapshot)

  const sourceBinding = sourceRead ? toSourceBinding(sourceRead) : null
  const receipt: IngestCommitReceipt | null = sourceRead && sourceBinding
    ? {
        ...sourceBinding,
        snapshotIdAtExtractionCommit: committedSnapshot.snapshotId ?? null,
        snapshotRevisionAtExtractionCommit: committedSnapshot.revision ?? null,
        snapshotJsonSha256AtExtractionCommit: await computeCheckpointDigest(
          JSON.stringify(committedSnapshot, null, 2),
        ),
        canonOutcome,
      }
    : null

  return {
    status: "committed",
    snapshot: committedSnapshot,
    canonOutcome,
    sourceBinding,
    receipt,
    factsStoreFailed,
    ...(factsSync.superseded > 0 ? { factsSupersededCount: factsSync.superseded } : {}),
  }
}

/** 构造 saveChapterIngestOutput 选项（保留原始章节正文供物理属性提取，满足函数体积棘轮）。 */
function buildIngestOutputOptions(
  title: unknown,
  sourceRead?: IngestSourceRead | null,
): { title?: string; draftText?: string } {
  const draftText = sourceRead ? (sourceRead.body ?? sourceRead.originalContent) : undefined
  return {
    title: typeof title === "string" ? title : undefined,
    ...(draftText !== undefined ? { draftText } : {}),
  }
}
