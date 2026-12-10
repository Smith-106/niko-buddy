/**
 * projection-audit.ts — MOD-16 多路投影对账日志（markdown / sqlite_canon / lancedb）
 * 与章节段落级原文偏移溯源 `evidenceSpan` 工具模块。
 *
 * 纪律：零 LLM，纯确定性数据对账与偏移定位；持久化读写走 `@/commands/fs`。
 */
import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "./novel-locks"

export type ProjectionBackendKind = "markdown" | "sqlite_canon" | "lancedb"

export interface ProjectionBackendStatus {
  backend: ProjectionBackendKind
  ok: boolean
  succeededCount: number
  failedCount: number
  errors: string[]
  retryAdvice: string | null
}

export interface MultiWayProjectionAuditLog {
  schemaVersion: "projection-audit/1.0"
  timestamp: number
  projectPath: string
  consistent: boolean
  backends: Record<ProjectionBackendKind, ProjectionBackendStatus>
  failedBackends: ProjectionBackendKind[]
  retryPlan: Array<{
    backend: ProjectionBackendKind
    action: string
    digests: string[]
  }>
  summary: string
}

/** 章节段落级原文偏移溯源结构。 */
export interface EvidenceSpan {
  /** 章节号（1-based 正整数）。 */
  chapterNumber: number
  /** 段落序号（1-based）。 */
  paragraphIndex: number
  /** 章节正文内起始字符偏移（0-based，含）。 */
  charStart: number
  /** 章节正文内结束字符偏移（0-based，不含）。 */
  charEnd: number
  /** 原文摘录片段（可选，便于审阅快速定位）。 */
  quote?: string
}

export interface EvidenceSpanQuery {
  chapterNumber?: number
  paragraphIndex?: number
  charStart?: number
  charEnd?: number
}

export interface BuildMultiWayAuditInput {
  projectPath: string
  timestamp: number
  outcomes: ReadonlyArray<{
    digest: string
    legacy: { ok: boolean; error?: string }
    canon: { ok: boolean; error?: string }
  }>
  lancedb?: {
    ok: boolean
    succeededCount?: number
    failedCount?: number
    error?: string
    digests?: readonly string[]
  }
}

const AUDIT_LOG_FILENAME = "projection-reconcile-audit.jsonl"

function buildBackendRetryAdvice(backend: ProjectionBackendKind, errors: readonly string[]): string | null {
  if (errors.length === 0) return null
  if (backend === "markdown") return "检查目录写权限后重放 canon-pending 队列的 legacyPayload 落盘"
  if (backend === "sqlite_canon") return "确认 SQLite canon_store 锁未占用，调用 replayPendingQueue 重放 canonPayload"
  return "检查 LanceDB 向量索引或嵌入配置后，针对受影响章节触发单章重嵌"
}

/**
 * 构建结构化多路投影对账日志：覆盖 `markdown` / `sqlite_canon` / `lancedb` 三路
 * 成功/失败统计、失败定位明细与可执行重试建议。
 */
export function buildMultiWayProjectionAudit(input: BuildMultiWayAuditInput): MultiWayProjectionAuditLog {
  const mdErrors: string[] = []
  const mdFailedDigests: string[] = []
  const sqlErrors: string[] = []
  const sqlFailedDigests: string[] = []

  let mdOk = 0
  let sqlOk = 0
  for (const item of input.outcomes) {
    if (item.legacy.ok) {
      mdOk += 1
    } else {
      mdFailedDigests.push(item.digest)
      mdErrors.push(`${item.digest}: ${item.legacy.error ?? "unknown"}`)
    }
    if (item.canon.ok) {
      sqlOk += 1
    } else {
      sqlFailedDigests.push(item.digest)
      sqlErrors.push(`${item.digest}: ${item.canon.error ?? "unknown"}`)
    }
  }

  const lanceErrs = input.lancedb && !input.lancedb.ok ? [input.lancedb.error ?? "lancedb projection failed"] : []
  const lanceOkCount = input.lancedb?.succeededCount ?? (input.lancedb?.ok === false ? 0 : input.outcomes.length)
  const lanceFailCount = input.lancedb?.failedCount ?? lanceErrs.length

  const backends: Record<ProjectionBackendKind, ProjectionBackendStatus> = {
    markdown: {
      backend: "markdown",
      ok: mdErrors.length === 0,
      succeededCount: mdOk,
      failedCount: mdErrors.length,
      errors: mdErrors,
      retryAdvice: buildBackendRetryAdvice("markdown", mdErrors),
    },
    sqlite_canon: {
      backend: "sqlite_canon",
      ok: sqlErrors.length === 0,
      succeededCount: sqlOk,
      failedCount: sqlErrors.length,
      errors: sqlErrors,
      retryAdvice: buildBackendRetryAdvice("sqlite_canon", sqlErrors),
    },
    lancedb: {
      backend: "lancedb",
      ok: lanceErrs.length === 0,
      succeededCount: lanceOkCount,
      failedCount: lanceFailCount,
      errors: lanceErrs,
      retryAdvice: buildBackendRetryAdvice("lancedb", lanceErrs),
    },
  }

  const failedBackends = (["markdown", "sqlite_canon", "lancedb"] as const).filter((b) => !backends[b].ok)
  const retryPlan = failedBackends.map((b) => ({
    backend: b,
    action: backends[b].retryAdvice ?? "重试对应投影",
    digests: b === "markdown" ? mdFailedDigests : b === "sqlite_canon" ? sqlFailedDigests : [...(input.lancedb?.digests ?? [])],
  }))

  const consistent = failedBackends.length === 0
  const summary = consistent
    ? `多路投影对账一致（markdown=${mdOk}, sqlite_canon=${sqlOk}, lancedb=${lanceOkCount}）。`
    : `多路投影存在差异，失败后端：${failedBackends.join(", ")}。`

  return {
    schemaVersion: "projection-audit/1.0",
    timestamp: input.timestamp,
    projectPath: normalizePath(input.projectPath),
    consistent,
    backends,
    failedBackends,
    retryPlan,
    summary,
  }
}

function readStrictInteger(primary: unknown, fallback: unknown): number {
  const val = primary ?? fallback
  return typeof val === "number" && Number.isInteger(val) ? val : Number.NaN
}

/** 校验并归一化序列化后的 `evidenceSpan` / `evidence_span` 对象。 */
export function normalizeEvidenceSpan(raw: unknown): EvidenceSpan | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const chapterNumber = readStrictInteger(r.chapterNumber, r.chapter_number)
  const paragraphIndex = readStrictInteger(r.paragraphIndex, r.paragraph_index)
  const charStart = readStrictInteger(r.charStart, r.char_start)
  const charEnd = readStrictInteger(r.charEnd, r.char_end)
  if (
    !Number.isInteger(chapterNumber) ||
    chapterNumber < 1 ||
    !Number.isInteger(paragraphIndex) ||
    paragraphIndex < 1 ||
    !Number.isInteger(charStart) ||
    charStart < 0 ||
    !Number.isInteger(charEnd) ||
    charEnd <= charStart
  ) {
    return null
  }
  const quote = typeof r.quote === "string" && r.quote.trim() ? r.quote.trim() : undefined
  return {
    chapterNumber,
    paragraphIndex,
    charStart,
    charEnd,
    ...(quote ? { quote } : {}),
  }
}

/** 在章节原文中定位片段或事实语句的段落索引与字符偏移区间。 */
export function locateEvidenceSpan(
  chapterText: string,
  snippetOrFact: string,
  chapterNumber: number,
): EvidenceSpan | null {
  const needle = snippetOrFact.trim()
  if (!chapterText || !needle || !Number.isInteger(chapterNumber) || chapterNumber < 1) return null

  let idx = chapterText.indexOf(needle)
  let matchLen = needle.length
  if (idx < 0) {
    const clauses = needle
      .split(/[：:，。！？；\s]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2)
      .sort((a, b) => b.length - a.length)
    for (const clause of clauses) {
      const hit = chapterText.indexOf(clause)
      if (hit >= 0) {
        idx = hit
        matchLen = clause.length
        break
      }
    }
  }
  if (idx < 0) return null

  const prefix = chapterText.slice(0, idx)
  const nonEmptyParasBefore = prefix.split(/\n+/).filter((p) => p.trim().length > 0).length
  const paragraphIndex = Math.max(1, prefix.endsWith("\n") || prefix.length === 0 ? nonEmptyParasBefore + 1 : nonEmptyParasBefore)
  const charStart = idx
  const charEnd = idx + matchLen
  const quote = chapterText.slice(charStart, Math.min(charEnd, charStart + 120))
  return {
    chapterNumber,
    paragraphIndex,
    charStart,
    charEnd,
    quote,
  }
}

export function formatEvidenceSpanRef(span: EvidenceSpan): string {
  return `ch${span.chapterNumber}#p${span.paragraphIndex}[${span.charStart}..${span.charEnd}]`
}

export function matchesEvidenceSpanQuery(
  span: EvidenceSpan | null | undefined,
  query: EvidenceSpanQuery,
): boolean {
  if (!span) return false
  if (query.chapterNumber !== undefined && span.chapterNumber !== query.chapterNumber) return false
  if (query.paragraphIndex !== undefined && span.paragraphIndex !== query.paragraphIndex) return false
  if (query.charStart !== undefined && span.charEnd <= query.charStart) return false
  if (query.charEnd !== undefined && span.charStart >= query.charEnd) return false
  return true
}

export function filterFactsByEvidenceSpan<T extends { evidenceSpan?: EvidenceSpan | null }>(
  items: readonly T[],
  query: EvidenceSpanQuery,
): T[] {
  return items.filter((item) => matchesEvidenceSpanQuery(item.evidenceSpan, query))
}

export type RawEvidenceSpanWire = {
  chapter_number: number
  paragraph_index: number
  char_start: number
  char_end: number
  quote?: string
}

/** 将内部 `EvidenceSpan` 序列化为 Rust/IPC snake_case 载荷（省略空 quote）。 */
export function toRawEvidenceSpan(span: EvidenceSpan): RawEvidenceSpanWire {
  const quote = span.quote?.trim()
  return {
    chapter_number: span.chapterNumber,
    paragraph_index: span.paragraphIndex,
    char_start: span.charStart,
    char_end: span.charEnd,
    ...(quote ? { quote } : {}),
  }
}

/** 校验并归一化入站/出站 `evidence_span` 载荷：undefined/非法忽略，null 原样保留。 */
export function sanitizeRawEvidenceSpan(raw: unknown): RawEvidenceSpanWire | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  const norm = normalizeEvidenceSpan(raw)
  return norm ? toRawEvidenceSpan(norm) : undefined
}

/** 将 `evidence_span` 注入 `episode` 或 `supersede.new_edges` 写负载。 */
export function embedEvidenceSpanInCanonPayload<T>(payload: T, span: EvidenceSpan): T {
  if (!payload || typeof payload !== "object") return payload
  const rawSpan = toRawEvidenceSpan(span)
  const p = payload as Record<string, unknown>
  if (p.kind === "episode" && p.episode && typeof p.episode === "object") {
    return {
      ...p,
      episode: { ...(p.episode as Record<string, unknown>), evidence_span: rawSpan },
    } as T
  }
  if (p.kind === "supersede" && p.request && typeof p.request === "object") {
    const req = p.request as Record<string, unknown>
    if (Array.isArray(req.new_edges)) {
      return {
        ...p,
        request: {
          ...req,
          new_edges: req.new_edges.map((edge) =>
            edge && typeof edge === "object"
              ? { ...(edge as Record<string, unknown>), evidence_span: rawSpan }
              : edge,
          ),
        },
      } as T
    }
  }
  return payload
}

export async function persistProjectionAuditLog(
  projectPath: string,
  log: MultiWayProjectionAuditLog,
): Promise<void> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  await withProjectLock(`projection-audit:${pp}`, async () => {
    const path = `${pp}/.novel/${AUDIT_LOG_FILENAME}`
    let prev = ""
    try {
      prev = await readFile(path)
    } catch (err) {
      if (!isFileNotFoundError(err)) {
        throw err
      }
      prev = ""
    }
    await createDirectory(`${pp}/.novel`)
    await writeFileAtomic(path, `${prev}${JSON.stringify(log)}\n`)
  })
}

export async function loadProjectionAuditLogs(projectPath: string): Promise<MultiWayProjectionAuditLog[]> {
  const path = `${normalizePath(projectPath)}/.novel/${AUDIT_LOG_FILENAME}`
  try {
    const raw = await readFile(path)
    const out: MultiWayProjectionAuditLog[] = []
    for (const line of raw.split("\n")) {
      const t = line.trim()
      if (!t) continue
      try {
        out.push(JSON.parse(t) as MultiWayProjectionAuditLog)
      } catch (err) {
        logger.warn("projection-audit", "skip malformed audit line", { error: toErrorMessage(err) })
      }
    }
    return out
  } catch (err) {
    if (!isFileNotFoundError(err)) {
      logger.warn("projection-audit", "failed to load projection audit logs", { error: toErrorMessage(err) })
    }
    return []
  }
}
