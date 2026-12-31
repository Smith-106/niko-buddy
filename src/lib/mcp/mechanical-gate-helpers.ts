// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * mechanical-gate-helpers.ts — `gate.check_mechanical` 纯位置/排序辅助、sha256 计算与叹号拆分评估。
 */

import { getFileModifiedTime, listDirectory } from "@/commands/fs"
import type { FileNode } from "@/types/wiki"
import {
  collectPriorInvariantHistory,
  evaluateDeclarativeInvariants,
  evaluateSecrecyLocks,
  INVARIANTS_FILE,
  isLockActiveAtChapter,
  normalizeDeclarativeInvariantsConfig,
  normalizeSecrecyLocksStore,
  SECRECY_LOCKS_FILE,
  type BookRules,
  type DeclarativeInvariantsConfig,
  type PriorChapterText,
  type SecrecyLockRule,
  type SecrecyLocksStore,
} from "@/lib/novel/canon"
import { extractChapterNumber, flattenMdFiles, isDraftChapterFile } from "@/lib/novel/chapter"
import { loadCharacterStates, sliceCharacterStateStoreAsOf, type CharacterStateStore } from "@/lib/novel/character"
import type { ResourceLedgerStore } from "@/lib/novel/memory"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import {
  COMPLIANCE_PLATFORMS,
  analyzeExclamationSplit,
  analyzeParagraphRhythm,
  analyzeTextHygieneAndMarkdownLeak,
  extractDeAiChapterBody,
  type CompliancePlatform,
  type ExclamationSplitAnalysis,
  type ParagraphRhythmReport,
  type TextHygieneReport,
} from "@/lib/novel/de-ai"
import {
  WORLD_TOPOLOGY_FILE,
  evaluateSpatiotemporalContinuity,
  parseWorldTopologyRaw,
  type WorldTopologyStore,
} from "@/lib/novel/planning"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import {
  ACCOUNT_STATE_FILE,
  accountStateStore,
  countAuthoritativeNonWhitespaceChars,
  evaluateAccountAndSlotGuard,
  evaluateRuntimeDeterminismGuards,
  mapRuntimeDeterminismToReviewResults,
  mapZeroFrameSeamToReviewResults,
  normalizeAccountStateStore,
  reconcileLedgerForMechanicalGate,
  verifyZeroFrameSeam,
  type AccountStateStore,
  type NovelReviewResult,
  type ZeroFrameSeamReport,
} from "@/lib/novel/review"
import type { MechanicalPinpointHit } from "./mechanical-gate"

/** 构造行起始偏移索引，供 O(log L) 计算 1-based 行列号。 */
export function buildLineStartOffsets(text: string): number[] {
  const starts: number[] = [0]
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10 /* \n */) {
      starts.push(i + 1)
    }
  }
  return starts
}

/** 根据字符偏移查 1-based 行列号。 */
export function offsetToLineColumn(lineStarts: readonly number[], offset: number): { line: number; column: number } {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid]! <= offset) lo = mid
    else hi = mid - 1
  }
  return {
    line: lo + 1,
    column: offset - lineStarts[lo]! + 1,
  }
}

export function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

export function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** 零分配统计非空白 Unicode 码点数（复用全仓统一量化契约 `chapter-body-stats`）。 */
export function countNonWhitespaceCodePoints(text: string): number {
  return countAuthoritativeNonWhitespaceChars(text)
}

export function countLiteralOccurrences(text: string, term: string): number {
  if (!term) return 0
  let count = 0
  let pos = 0
  while (pos <= text.length) {
    const idx = text.indexOf(term, pos)
    if (idx === -1) break
    count += 1
    pos = idx + term.length
  }
  return count
}

export function pinpointTierRank(tier: MechanicalPinpointHit["tier"]): number {
  if (tier === "1A") return 0
  if (tier === "slop") return 1
  if (tier === "1B") return 2
  return 3
}

/** 计算与 `draft.read` / `draft.patch` / `draft.record_review` 一致的原文 SHA-256 摘要。 */
export async function computeMechanicalGateBodySha256(content: string): Promise<string> {
  return computeCheckpointDigest(content)
}

/** 评估引号内对话与引号外纯叙述叹号拆分，仅在超限时追加 P1 warning。 */
export function evaluateMechanicalExclamationSplit(
  body: string,
  bookRules: BookRules,
  p1ReviewResults: NovelReviewResult[],
): ExclamationSplitAnalysis {
  const result = analyzeExclamationSplit(body, bookRules.punctuationPolicy)
  if (result.warnings.length > 0) {
    p1ReviewResults.push({
      severity: "warning",
      type: "anti_ai",
      message: `叹号拆分警告: ${result.warnings.join("；")}`,
      evidence: `narration=${result.narrationExclamations}(${result.narrationPerK}/k), dialogue=${result.dialogueExclamations}(${result.dialoguePerK}/k)`,
      relatedMemory: ".novel/book-rules.json",
      suggestion: "仅保留有情绪依据的对话感叹号；纯叙述张力靠动词、短句与动作细节表达",
    })
  }
  return result
}

/** 评估 Wave C 段落级韵律门（含 H11 段首前 3 汉字重复）与文本卫生/Markdown 泄露。 */
export function evaluateMechanicalWaveCGates(
  rawText: string,
  body: string,
  bookRules: BookRules,
  p1ReviewResults: NovelReviewResult[],
): { paragraphRhythm: ParagraphRhythmReport; textHygiene: TextHygieneReport } {
  const paragraphRhythm = analyzeParagraphRhythm(body, bookRules.paragraphRhythmPolicy)
  for (const finding of paragraphRhythm.findings) {
    p1ReviewResults.push({
      severity: finding.severity,
      type: finding.code === "h11_opening_repeat" ? "anti_ai" : "style",
      message: finding.message,
      evidence: finding.evidence,
      relatedMemory: ".novel/book-rules.json",
      suggestion:
        finding.code === "para_sd_tofu_block"
          ? "拉长短段差距并打破等长豆腐块排版，保证叙述起伏"
          : finding.code === "h11_opening_repeat"
            ? "改写重复段首前 3 汉字，避免连续或跨段相同起手"
            : "调整段落长度分布，避免碎段堆叠或超长非对话段",
    })
  }
  const textHygiene = analyzeTextHygieneAndMarkdownLeak(rawText, body)
  for (const finding of textHygiene.findings) {
    p1ReviewResults.push({
      severity: finding.severity,
      type: "anti_ai",
      message: finding.message,
      evidence: finding.evidence,
      relatedMemory: "",
      suggestion:
        finding.code === "utf8_bom"
          ? "以 UTF-8 无 BOM 格式重新保存草稿"
          : finding.code === "non_lf_newline"
            ? "将换行符统一为纯 LF（\\n）"
            : "清除正文残留的 Markdown 代码块/标题/加粗/列表/表格/链接标记",
    })
  }
  return { paragraphRhythm, textHygiene }
}

const CHAPTER_CANDIDATE_SUBDIRS = ["QM/chapters", "wiki/chapters", "chapters"] as const
const INVARIANT_CHAPTER_READ_CONCURRENCY = 8
const PRIOR_CHAPTER_CACHE_TTL_MS = 60_000
const MAX_PRIOR_CHAPTER_CACHE_ENTRIES = 600

interface CachedChapterRead {
  raw: string
  body: string
  cachedAt: number
  mtimeMs: number | null
  capturedSeq: number
}

interface PriorChapterFileRef {
  name: string
  path: string
  mtime_ms?: number
}

// 按 readFileText 引用隔离缓存：生产共享单读盘函数热缓存，单测各自独立避免跨用例串扰。
let priorChapterCaches = new WeakMap<(path: string) => Promise<string>, Map<string, CachedChapterRead>>()
let priorChapterInFlight = new WeakMap<(path: string) => Promise<string>, Map<string, Promise<CachedChapterRead>>>()
let priorChapterInvalidationSeq = 0
const projectInvalidationSeq = new Map<string, number>()

function getRequiredProjectInvalidationSeq(fileKey: string): number {
  let maxSeq = 0
  for (const [root, seq] of projectInvalidationSeq) {
    if (seq > maxSeq && (fileKey === root || fileKey.startsWith(`${root}/`))) {
      maxSeq = seq
    }
  }
  return maxSeq
}

/**
 * #160.5b：清理前序章节不变量缓存。
 * - 不传 `projectPath` 时全量清空；
 * - 传入 `projectPath` 时递增该项目前缀的失效代际，使既有缓存与在途读盘槽位均立刻失效，避免正式章写回后 60s 内命中脏缓存。
 */
export function clearPriorChapterInvariantCache(projectPath?: string): void {
  priorChapterInvalidationSeq += 1
  if (!projectPath || !projectPath.trim()) {
    priorChapterCaches = new WeakMap()
    priorChapterInFlight = new WeakMap()
    projectInvalidationSeq.clear()
    return
  }
  const normalizedRoot = normalizePath(projectPath).replace(/\/+$/, "")
  if (projectInvalidationSeq.size >= 256 && !projectInvalidationSeq.has(normalizedRoot)) {
    const oldest = projectInvalidationSeq.keys().next().value
    if (oldest !== undefined) projectInvalidationSeq.delete(oldest)
  }
  projectInvalidationSeq.set(normalizedRoot, priorChapterInvalidationSeq)
}

function isValidMtimeMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

async function resolvePriorChapterMtimeMs(
  filePath: string,
  knownMtimeMs?: number,
): Promise<number | null> {
  if (isValidMtimeMs(knownMtimeMs)) {
    return knownMtimeMs
  }
  try {
    const mtime = await getFileModifiedTime(filePath)
    return isValidMtimeMs(mtime) ? mtime : null
  } catch (err) {
    // 非 Tauri 单测环境或未 mock getFileModifiedTime 时平滑降级至既有 TTL 缓存。
    if (!isMissingInvariantsFileError(err) && typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
      logger.warn("mcp:mechanical-gate", "getFileModifiedTime unavailable for prior chapter cache; falling back to TTL", {
        path: filePath,
        error: toErrorMessage(err),
      })
    }
    return null
  }
}

function isPriorChapterCacheFresh(
  hit: CachedChapterRead,
  currentMtimeMs: number | null,
  now: number,
): boolean {
  if (now - hit.cachedAt >= PRIOR_CHAPTER_CACHE_TTL_MS) return false
  if (hit.mtimeMs !== null || currentMtimeMs !== null) {
    return hit.mtimeMs === currentMtimeMs
  }
  return true
}

async function readChapterCached(
  readFileText: (path: string) => Promise<string>,
  filePath: string,
  knownMtimeMs?: number,
): Promise<CachedChapterRead> {
  const key = normalizePath(filePath)
  let cache = priorChapterCaches.get(readFileText)
  if (!cache) {
    cache = new Map()
    priorChapterCaches.set(readFileText, cache)
  }
  const currentMtimeMs = await resolvePriorChapterMtimeMs(filePath, knownMtimeMs)
  const requiredSeq = getRequiredProjectInvalidationSeq(key)
  const now = Date.now()
  const hit = cache.get(key)
  if (hit && hit.capturedSeq >= requiredSeq && isPriorChapterCacheFresh(hit, currentMtimeMs, now)) {
    return hit
  }
  if (hit) {
    cache.delete(key)
  }
  let inFlightMap = priorChapterInFlight.get(readFileText)
  if (!inFlightMap) {
    inFlightMap = new Map()
    priorChapterInFlight.set(readFileText, inFlightMap)
  }
  const seqAtStart = priorChapterInvalidationSeq
  const inFlightKey = `${key}@${currentMtimeMs ?? "nomtime"}@${seqAtStart}`
  const pending = inFlightMap.get(inFlightKey)
  if (pending) return pending

  const promise = (async () => {
    try {
      const raw = await readFileText(filePath)
      const extracted = extractDeAiChapterBody(raw)
      const entry: CachedChapterRead = {
        raw,
        body: extracted.trim().length > 0 ? extracted : raw,
        cachedAt: Date.now(),
        mtimeMs: currentMtimeMs,
        capturedSeq: seqAtStart,
      }
      if (seqAtStart < getRequiredProjectInvalidationSeq(key)) {
        return entry
      }
      if (cache.size >= MAX_PRIOR_CHAPTER_CACHE_ENTRIES) {
        const oldestKey = cache.keys().next().value
        if (oldestKey !== undefined) cache.delete(oldestKey)
      }
      const latest = cache.get(key)
      if (!latest || latest.mtimeMs === null || currentMtimeMs === null || currentMtimeMs >= latest.mtimeMs) {
        cache.set(key, entry)
      }
      return entry
    } finally {
      inFlightMap.delete(inFlightKey)
    }
  })()
  inFlightMap.set(inFlightKey, promise)
  return promise
}

async function mapWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const out = new Array<R>(items.length)
  let nextIndex = 0
  const count = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex
        nextIndex += 1
        out[idx] = await worker(items[idx]!)
      }
    }),
  )
  return out
}

function collectNodeMtimeMap(nodes: readonly FileNode[], out: Map<string, number>): void {
  for (const node of nodes) {
    if (node.is_dir) {
      if (node.children) collectNodeMtimeMap(node.children, out)
    } else if (isValidMtimeMs(node.mtime_ms)) {
      out.set(normalizePath(node.path), node.mtime_ms)
    }
  }
}

/** 只读扫描项目正式章节文件（依次优先 QM/chapters、wiki/chapters、chapters，去重归一化路径）。 */
export async function listProjectFormalChaptersReadOnly(
  projectPath: string,
): Promise<Array<{ name: string; path: string; mtime_ms?: number }>> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const results = await Promise.all(
    CHAPTER_CANDIDATE_SUBDIRS.map(async (subdir) => {
      const dir = `${root}/${subdir}`
      try {
        const tree = await listDirectory(dir)
        const mtimes = new Map<string, number>()
        collectNodeMtimeMap(tree, mtimes)
        return flattenMdFiles(tree).map((item): PriorChapterFileRef => {
          const mtime = mtimes.get(normalizePath(item.path))
          return mtime !== undefined ? { ...item, mtime_ms: mtime } : item
        })
      } catch (err) {
        if (!isFileNotFoundError(err)) {
          logger.warn("mcp:mechanical-gate", "listProjectFormalChaptersReadOnly skipped dir", {
            dir,
            error: toErrorMessage(err),
          })
        }
        return []
      }
    }),
  )
  const seenPaths = new Set<string>()
  const merged: PriorChapterFileRef[] = []
  for (const list of results) {
    for (const entry of list) {
      const key = normalizePath(entry.path)
      if (seenPaths.has(key)) continue
      seenPaths.add(key)
      merged.push(entry)
    }
  }
  return merged
}

function isChapterInOptionalRange(chapterNumber: number, range?: [number, number]): boolean {
  if (!range) return true
  const [from, to] = range[0] <= range[1] ? range : [range[1], range[0]]
  return chapterNumber >= from && chapterNumber <= to
}

function needsPriorInvariantHistory(
  config: DeclarativeInvariantsConfig,
  chapterNumber: number | undefined,
): chapterNumber is number {
  if (chapterNumber === undefined || chapterNumber <= 1) return false
  const hasMonotonic = config.monotonicBoundRules.some(
    (rule) => Boolean(rule.monotonic) && isChapterInOptionalRange(chapterNumber, rule.activeChapters),
  )
  return hasMonotonic || config.cooldownRules.length > 0
}

async function loadPriorChaptersForInvariants(
  projectPath: string,
  chapterNumber: number,
  readFileText: (path: string) => Promise<string>,
  listChapters: (projectPath: string) => Promise<Array<PriorChapterFileRef>>,
): Promise<PriorChapterText[]> {
  let files: Array<PriorChapterFileRef>
  try {
    files = await listChapters(projectPath)
  } catch (err) {
    logger.warn("mcp:mechanical-gate", "listChapters failed while loading prior invariant history", {
      projectPath,
      error: toErrorMessage(err),
    })
    return []
  }

  const byChapter = new Map<number, PriorChapterFileRef>()
  for (const file of files) {
    if (isDraftChapterFile(file.name)) continue
    const num = extractChapterNumber(file.name)
    if (num === null || num < 1 || num >= chapterNumber) continue
    if (!byChapter.has(num)) byChapter.set(num, file)
  }

  const targets = [...byChapter.entries()].sort((a, b) => a[0] - b[0])
  if (targets.length === 0) return []

  const loaded = await mapWithBoundedConcurrency(
    targets,
    INVARIANT_CHAPTER_READ_CONCURRENCY,
    async ([num, file]): Promise<PriorChapterText | null> => {
      try {
        const cached = await readChapterCached(readFileText, file.path, file.mtime_ms)
        return { chapterNumber: num, text: cached.body }
      } catch (err) {
        logger.warn("mcp:mechanical-gate", "Failed to read prior chapter for invariant history", {
          chapterNumber: num,
          path: file.path,
          error: toErrorMessage(err),
        })
        return null
      }
    },
  )
  return loaded.filter((item): item is PriorChapterText => item !== null)
}

function isMissingInvariantsFileError(err: unknown): boolean {
  if (err instanceof SyntaxError) return false
  const msg = toErrorMessage(err)
  if (/\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b/i.test(msg)) {
    return false
  }
  return isFileNotFoundError(err) || /\bNotFound\b/.test(msg)
}

function isResourceLedgerStoreShape(raw: unknown): raw is ResourceLedgerStore {
  return Boolean(
    raw &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    Array.isArray((raw as ResourceLedgerStore).entries),
  )
}

async function loadOptionalResourceLedgerReadOnly(
  projectPath: string,
  readFileText: (path: string) => Promise<string>,
): Promise<ResourceLedgerStore | undefined> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const containerPath = `${root}/.novel/ledgers-store.json`
  try {
    const raw = await readFileText(containerPath)
    if (raw && raw.trim()) {
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as Record<string, unknown>
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && isResourceLedgerStoreShape(parsed.resourceLedger)) {
        return parsed.resourceLedger
      }
    }
  } catch (err) {
    if (!isMissingInvariantsFileError(err)) {
      logger.warn("mcp:mechanical-gate", "Failed to read ledgers-store.json for declarative invariants", {
        projectPath,
        error: toErrorMessage(err),
      })
    }
  }

  const legacyPath = `${root}/.novel/resource-ledger.json`
  try {
    const raw = await readFileText(legacyPath)
    if (!raw || !raw.trim()) return undefined
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
    if (isResourceLedgerStoreShape(parsed)) return parsed
    logger.warn("mcp:mechanical-gate", "Invalid resource-ledger.json root shape for declarative invariants", {
      projectPath,
    })
    return undefined
  } catch (err) {
    if (!isMissingInvariantsFileError(err)) {
      logger.warn("mcp:mechanical-gate", "Failed to read resource-ledger.json for declarative invariants", {
        projectPath,
        error: toErrorMessage(err),
      })
    }
    return undefined
  }
}

/** 严格只读加载并评估 `.novel/invariants.json` 声明式数值/边界/冷却/禁词/槽位/池隔离/汇率不变量（Issue #101 / #109 / #155.2）。 */
export async function loadAndEvaluateDeclarativeInvariants(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  readFileText: (path: string) => Promise<string>,
  listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>,
): Promise<{ reviewResults: NovelReviewResult[]; loadError?: string }> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const filePath = `${root}/${INVARIANTS_FILE}`
  let raw: string
  try {
    raw = await readFileText(filePath)
  } catch (err) {
    if (isMissingInvariantsFileError(err)) return { reviewResults: [] }
    return { reviewResults: [], loadError: toErrorMessage(err) }
  }
  if (!raw || !raw.trim()) return { reviewResults: [] }

  let config: DeclarativeInvariantsConfig
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { reviewResults: [], loadError: `${INVARIANTS_FILE} 根节点必须为 JSON 对象` }
    }
    config = normalizeDeclarativeInvariantsConfig(parsed)
  } catch (err) {
    return { reviewResults: [], loadError: toErrorMessage(err) }
  }

  let priorMetricValues: Record<string, number> | undefined
  let priorTriggerChapters: Record<string, number> | undefined
  if (needsPriorInvariantHistory(config, chapterNumber)) {
    const priorChapters = await loadPriorChaptersForInvariants(
      projectPath,
      chapterNumber,
      readFileText,
      listChapters ?? listProjectFormalChaptersReadOnly,
    )
    const history = collectPriorInvariantHistory(priorChapters, config, chapterNumber)
    priorMetricValues = history.priorMetricValues
    priorTriggerChapters = history.priorTriggerChapters
  }

  const needsLedger = config.loadoutSlotRules?.some((rule) => rule.enforceCarriedState !== false) ?? false
  const resourceLedger = needsLedger ? await loadOptionalResourceLedgerReadOnly(projectPath, readFileText) : undefined

  const report = evaluateDeclarativeInvariants({
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    text: body,
    config,
    ...(priorMetricValues ? { priorMetricValues } : {}),
    ...(priorTriggerChapters ? { priorTriggerChapters } : {}),
    ...(resourceLedger ? { resourceLedger } : {}),
  })
  return {
    reviewResults: report.findings.map((finding) => ({
      severity: finding.severity === "P0" ? "error" : "warning",
      type: "consistency_mechanical",
      message: `[不变量 ${finding.ruleId}] ${finding.message}`,
      evidence: finding.evidence ?? finding.ruleId,
      relatedMemory: INVARIANTS_FILE,
      suggestion:
        finding.severity === "P0"
          ? "违反项目声明式硬不变量（守恒/单调/冷却/章节区间禁词/装配槽位/资金池隔离/多币种汇率），请修正正文或显式记录变更"
          : "触发声明式不变量提示，请核对章节设定与数值一致性",
    })),
  }
}

const CRITICAL_SECRECY_SUGGESTED_FIELDS = new Set([
  "secretId",
  "unlockedAtChapter",
  "plantedChapter",
  "forbiddenWitnesses",
  "triggerLexemes",
  "locks",
])

function mapSecrecySchemaWarningsToReviewResults(store: SecrecyLocksStore): NovelReviewResult[] {
  if (!store.warnings || store.warnings.length === 0) return []
  return store.warnings.map((w) => {
    const isCritical =
      w.code === "MISSING_REQUIRED_FIELD"
      || w.code === "INVALID_FIELD_TYPE"
      || (w.suggestedField !== undefined && CRITICAL_SECRECY_SUGGESTED_FIELDS.has(w.suggestedField))
    return {
      severity: isCritical ? "error" : "warning",
      type: "consistency_mechanical",
      message: `[保密锁 Schema ${w.code}] ${w.message}`,
      evidence: `secretId=${w.secretId}, field=${w.field}${w.suggestedField ? `, suggested=${w.suggestedField}` : ""}`,
      relatedMemory: SECRECY_LOCKS_FILE,
      suggestion: w.suggestedField
        ? `请修正 ${SECRECY_LOCKS_FILE} 中的字段 "${w.field}" 为规范字段 "${w.suggestedField}"，避免保密锁被静默忽略`
        : `请检查并修正 ${SECRECY_LOCKS_FILE} 中的非法或未知字段 "${w.field}"`,
    }
  })
}

/** 严格只读加载并评估 `.novel/secrecy-locks.json` 信息差保密锁（Issue #101 / #112 / #220-2，损坏时 Fail-Closed）。 */
export async function loadAndEvaluateSecrecyLocks(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  readFileText: (path: string) => Promise<string>,
): Promise<{ reviewResults: NovelReviewResult[]; activeLocks: SecrecyLockRule[]; loadError?: string }> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const filePath = `${root}/${SECRECY_LOCKS_FILE}`
  let raw: string
  try {
    raw = await readFileText(filePath)
  } catch (err) {
    if (isMissingInvariantsFileError(err)) return { reviewResults: [], activeLocks: [] }
    return { reviewResults: [], activeLocks: [], loadError: toErrorMessage(err) }
  }
  if (!raw || !raw.trim()) return { reviewResults: [], activeLocks: [] }

  let store: SecrecyLocksStore
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { reviewResults: [], activeLocks: [], loadError: `${SECRECY_LOCKS_FILE} 根节点必须为 JSON 对象` }
    }
    store = normalizeSecrecyLocksStore(parsed)
  } catch (err) {
    return { reviewResults: [], activeLocks: [], loadError: toErrorMessage(err) }
  }

  const schemaWarningResults = mapSecrecySchemaWarningsToReviewResults(store)
  if (store.locks.length === 0 || chapterNumber === undefined) {
    // 即使尚无生效锁或未传章号，仍暴露 Schema 错键告警，杜绝静默忽略
    return { reviewResults: schemaWarningResults, activeLocks: [] }
  }
  const activeLocks = store.locks.filter((lock) => isLockActiveAtChapter(lock, chapterNumber))
  const report = evaluateSecrecyLocks({
    chapterNumber,
    text: body,
    store,
  })
  return {
    activeLocks,
    reviewResults: [
      ...schemaWarningResults,
      ...report.findings.map((finding) => ({
        severity: finding.severity === "P0" ? ("error" as const) : ("warning" as const),
        type: "consistency_mechanical",
        message: `[保密锁 ${finding.secretId}] ${finding.message}`,
        evidence: `scene=${finding.sceneIndex}, line=${finding.lineNumber}, witness=${finding.witness}, lexeme=${finding.matchedLexeme}`,
        relatedMemory: SECRECY_LOCKS_FILE,
        suggestion:
          finding.severity === "P0"
            ? "疑似向禁知见证人泄露未解锁秘密，请调整场景对话/视角或先满足解锁条件（需审校复核确认）"
            : "触发信息差保密锁提示，请核对角色视角与已知信息边界",
      })),
    ],
  }
}

/** 严格只读加载并评估 `.novel/account-state.json` 复式记账 + 跨章常驻槽位/冷却/资源池护栏（Issue #220-1）。 */
export async function loadAndEvaluateAccountStateGuard(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  readFileText: (path: string) => Promise<string>,
): Promise<{ p0ReviewResults: NovelReviewResult[]; p1ReviewResults: NovelReviewResult[]; loadError?: string }> {
  const filePath = accountStateStore.filePath(projectPath)
  let raw: string
  try {
    raw = await readFileText(filePath)
  } catch (err) {
    if (isMissingInvariantsFileError(err)) return { p0ReviewResults: [], p1ReviewResults: [] }
    const detail = toErrorMessage(err)
    logger.warn("mcp:mechanical-gate", "Failed to read account-state.json (fail-closed)", { filePath, error: detail })
    return { p0ReviewResults: [], p1ReviewResults: [], loadError: detail }
  }
  if (!raw || !raw.trim()) return { p0ReviewResults: [], p1ReviewResults: [] }

  let store: AccountStateStore
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { p0ReviewResults: [], p1ReviewResults: [], loadError: `${ACCOUNT_STATE_FILE} 根节点必须为 JSON 对象` }
    }
    store = normalizeAccountStateStore(parsed)
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("mcp:mechanical-gate", "Failed to parse account-state.json (fail-closed)", { filePath, error: detail })
    return { p0ReviewResults: [], p1ReviewResults: [], loadError: detail }
  }

  const p0ReviewResults: NovelReviewResult[] = []
  const p1ReviewResults: NovelReviewResult[] = []

  const ledgerReport = reconcileLedgerForMechanicalGate(store)
  for (const disc of ledgerReport.doubleEntry.discrepancies) {
    const item: NovelReviewResult = {
      severity: disc.severity === "error" ? "error" : "warning",
      type: "consistency_mechanical",
      message: `[复式账本 ${disc.code}] ${disc.message}`,
      evidence: `chapter=${disc.chapter}, subject=${disc.subject}, expected=${disc.expected ?? ""}, actual=${disc.actual ?? ""}`,
      relatedMemory: ACCOUNT_STATE_FILE,
      suggestion: "请核对账户期初期末余额与跨章收支变动，确保复式记账守恒",
    }
    if (disc.severity === "error") p0ReviewResults.push(item)
    else p1ReviewResults.push(item)
  }
  for (const drift of ledgerReport.balanceDriftFindings) {
    p0ReviewResults.push({
      severity: "error",
      type: "consistency_mechanical",
      message: `[账户余额对账 ${drift.code}] ${drift.message}`,
      evidence: drift.evidence,
      relatedMemory: ACCOUNT_STATE_FILE,
      suggestion: "请对齐 account-state.json 期末余额与最近一笔章节流水",
    })
  }

  if (chapterNumber !== undefined) {
    const guardReport = evaluateAccountAndSlotGuard(store, chapterNumber, body)
    for (const finding of guardReport.findings) {
      const mapped: NovelReviewResult = {
        severity: finding.severity === "P0" ? "error" : "warning",
        type: "consistency_mechanical",
        message: `[账户槽位护栏 ${finding.code}] ${finding.message}`,
        evidence: finding.evidence,
        relatedMemory: ACCOUNT_STATE_FILE,
        suggestion: "请修正余额计算、先显式换槽再动用未装配神通，或满足冷却与资源池扣减条件",
      }
      if (finding.severity === "P0") p0ReviewResults.push(mapped)
      else p1ReviewResults.push(mapped)
    }
  }

  return { p0ReviewResults, p1ReviewResults }
}

/** 严格只读执行 Issue #220-3 运行时确定性护栏（结构克隆 + 属性面板倾倒 + 元指令泄漏 + 时代违和预设包）。 */
export async function evaluateMechanicalRuntimeDeterminism(params: {
  projectPath: string
  body: string
  chapterNumber: number | undefined
  genre: string | undefined
  bookRules: BookRules
  readFileText: (path: string) => Promise<string>
  listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
}): Promise<{ p0ReviewResults: NovelReviewResult[]; p1ReviewResults: NovelReviewResult[] }> {
  const recentChapters: Array<{ chapterNumber: number; text: string }> = []
  if (params.chapterNumber !== undefined && params.chapterNumber > 1 && params.listChapters) {
    try {
      const files: Array<PriorChapterFileRef> = await params.listChapters(params.projectPath)
      const candidates = files
        .filter((f) => !isDraftChapterFile(f.name))
        .map((f) => ({ file: f, num: extractChapterNumber(f.name) }))
        .filter((x): x is { file: PriorChapterFileRef; num: number } =>
          x.num !== null && x.num >= 1 && x.num < params.chapterNumber!)
        .sort((a, b) => b.num - a.num)
        .slice(0, 5)
      const loaded = await mapWithBoundedConcurrency(candidates, 4, async ({ file, num }) => {
        try {
          const cached = await readChapterCached(params.readFileText, file.path, file.mtime_ms)
          return { chapterNumber: num, text: cached.body }
        } catch (err) {
          logger.warn("mcp:mechanical-gate", "recent chapter read skipped for structural clone guard", {
            chapterNumber: num,
            error: toErrorMessage(err),
          })
          return null
        }
      })
      for (const item of loaded) {
        if (item) recentChapters.push(item)
      }
    } catch (err) {
      logger.warn("mcp:mechanical-gate", "listChapters skipped for structural clone guard", {
        error: toErrorMessage(err),
      })
    }
  }

  const report = evaluateRuntimeDeterminismGuards({
    text: params.body,
    genre: params.genre,
    recentChapters,
    metaLeakOptions: {
      exemptTerms: params.bookRules.allowedDeviations,
    },
    eraPresetOptions: {
      genre: params.genre,
      whitelist: params.bookRules.allowedDeviations,
      exemptContexts: params.bookRules.eraConstraints?.exemptContexts,
      severity: params.bookRules.eraConstraints?.severity === "error" ? "error" : "warning",
    },
  })
  return mapRuntimeDeterminismToReviewResults(report)
}

/** 严格只读加载上一章 N-1 切口并执行零帧衔接物理连续性核验（Issue #155.1，零 LLM、零写盘）。 */
export async function loadAndEvaluateZeroFrameSeam(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  readFileText: (path: string) => Promise<string>,
  options?: {
    previousChapterContent?: string
    includeSeamCheck?: boolean
    knownCharacters?: readonly string[]
    activeSecrecyLocks?: readonly SecrecyLockRule[]
    listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  },
): Promise<{
  report?: ZeroFrameSeamReport
  p0ReviewResults: NovelReviewResult[]
  p1ReviewResults: NovelReviewResult[]
}> {
  if (options?.includeSeamCheck === false) {
    return { p0ReviewResults: [], p1ReviewResults: [] }
  }

  let prevText: string | undefined
  if (typeof options?.previousChapterContent === "string" && options.previousChapterContent.trim().length > 0) {
    prevText = options.previousChapterContent
  } else if (chapterNumber !== undefined && chapterNumber > 1) {
    const prevChapter = chapterNumber - 1
    try {
      const listFn = options?.listChapters ?? listProjectFormalChaptersReadOnly
      const files: Array<PriorChapterFileRef> = await listFn(projectPath)
      const prevFile = files.find((f) => !isDraftChapterFile(f.name) && extractChapterNumber(f.name) === prevChapter)
      if (prevFile) {
        const cached = await readChapterCached(readFileText, prevFile.path, prevFile.mtime_ms)
        prevText = cached.body
      }
    } catch (err) {
      if (!isMissingInvariantsFileError(err)) {
        logger.warn("mcp:mechanical-gate", "Failed to read prior chapter for zero-frame seam check", {
          chapterNumber: prevChapter,
          error: toErrorMessage(err),
        })
      }
    }
  }

  if (!prevText || !prevText.trim()) {
    return { p0ReviewResults: [], p1ReviewResults: [] }
  }

  const report = verifyZeroFrameSeam({
    previousChapterText: prevText,
    currentChapterText: body,
    ...(chapterNumber !== undefined && chapterNumber > 1 ? { previousChapterNumber: chapterNumber - 1 } : {}),
    ...(chapterNumber !== undefined ? { currentChapterNumber: chapterNumber } : {}),
    ...(options?.knownCharacters ? { knownCharacters: options.knownCharacters } : {}),
    ...(options?.activeSecrecyLocks ? { activeSecrecyLocks: options.activeSecrecyLocks } : {}),
  })
  const { p0ReviewResults, p1ReviewResults } = mapZeroFrameSeamToReviewResults(report)
  return { report, p0ReviewResults, p1ReviewResults }
}

function extractLocationsAsOf(
  store: CharacterStateStore | null | undefined,
  asOfChapter: number,
): Record<string, string> {
  if (!store || !Array.isArray(store.characters)) return {}
  const sliced = sliceCharacterStateStoreAsOf(store, asOfChapter).store
  const out: Record<string, string> = {}
  for (const ch of sliced.characters) {
    const name = ch.characterName.trim()
    const loc = ch.currentLocation.trim()
    if (name && loc) out[name] = loc
  }
  return out
}

async function readCharacterStatesFromContainerOrLegacy(
  projectPath: string,
  readFileText: (path: string) => Promise<string>,
): Promise<CharacterStateStore | null> {
  // #161.3：优先读取合并域容器 .novel/characters-store.json#characterStates，缺失时再回退旧单文件与 loadCharacterStates。
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const tryRead = async (
    filePath: string,
    label: string,
    extract: (parsed: unknown) => CharacterStateStore | null,
  ): Promise<CharacterStateStore | null> => {
    try {
      const raw = await readFileText(filePath)
      if (!raw || !raw.trim()) return null
      return extract(JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown)
    } catch (err) {
      if (!isMissingInvariantsFileError(err)) {
        logger.warn("mcp:mechanical-gate", `Failed to read ${label} for spatiotemporal baseline`, {
          error: toErrorMessage(err),
        })
      }
      return null
    }
  }
  const fromContainer = await tryRead(`${root}/.novel/characters-store.json`, "characters-store.json", (parsed) => {
    if (!parsed || typeof parsed !== "object") return null
    const slice = (parsed as Record<string, unknown>).characterStates as CharacterStateStore | undefined
    return slice && Array.isArray(slice.characters) ? slice : null
  })
  if (fromContainer) return fromContainer

  const fromLegacy = await tryRead(`${root}/.novel/character-states.json`, "character-states.json", (parsed) => {
    const store = parsed as CharacterStateStore | null
    return store && Array.isArray(store.characters) ? store : null
  })
  if (fromLegacy) return fromLegacy

  try {
    return await loadCharacterStates(projectPath)
  } catch (err) {
    if (!isMissingInvariantsFileError(err)) {
      logger.warn("mcp:mechanical-gate", "Failed to load character states via domain container loader", {
        error: toErrorMessage(err),
      })
    }
    return null
  }
}

async function resolvePriorChapterLocationsFromStore(
  projectPath: string,
  prevChapter: number,
  readFileText: (path: string) => Promise<string>,
  characterStatesPromise?: Promise<CharacterStateStore | null>,
): Promise<Record<string, string>> {
  if (characterStatesPromise) {
    try {
      return extractLocationsAsOf(await characterStatesPromise, prevChapter)
    } catch (err) {
      logger.warn("mcp:mechanical-gate", "characterStatesPromise unavailable for spatiotemporal baseline", {
        error: toErrorMessage(err),
      })
      return {}
    }
  }
  const loadedStore = await readCharacterStatesFromContainerOrLegacy(projectPath, readFileText)
  return extractLocationsAsOf(loadedStore, prevChapter)
}

async function resolvePriorChapterSpatiotemporalContext(
  projectPath: string,
  chapterNumber: number,
  topology: WorldTopologyStore,
  readFileText: (path: string) => Promise<string>,
  options?: {
    listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
    characterStatesPromise?: Promise<CharacterStateStore | null>
  },
): Promise<{ previousCharacterLocations?: Record<string, string>; previousTimestampHours?: number }> {
  if (chapterNumber <= 1) return {}
  const prevChapter = chapterNumber - 1
  const locations = await resolvePriorChapterLocationsFromStore(
    projectPath,
    prevChapter,
    readFileText,
    options?.characterStatesPromise,
  )

  let previousTimestampHours: number | undefined
  try {
    const listFn = options?.listChapters ?? listProjectFormalChaptersReadOnly
    const files: Array<PriorChapterFileRef> = await listFn(projectPath)
    const prevFile = files.find((f) => !isDraftChapterFile(f.name) && extractChapterNumber(f.name) === prevChapter)
    if (prevFile) {
      const cached = await readChapterCached(readFileText, prevFile.path, prevFile.mtime_ms)
      const prevReport = evaluateSpatiotemporalContinuity({
        chapterNumber: prevChapter,
        content: cached.raw,
        topology,
        ...(Object.keys(locations).length > 0 ? { previousCharacterLocations: locations } : {}),
      })
      Object.assign(locations, prevReport.inferredTimeline.finalCharacterLocations)
      if (prevReport.inferredTimeline.anchors.length > 0) {
        previousTimestampHours = prevReport.inferredTimeline.endHours
      }
    }
  } catch (err) {
    logger.warn("mcp:mechanical-gate", "Failed to read prior chapter for spatiotemporal baseline", {
      error: toErrorMessage(err),
    })
  }

  return {
    ...(Object.keys(locations).length > 0 ? { previousCharacterLocations: locations } : {}),
    ...(previousTimestampHours !== undefined ? { previousTimestampHours } : {}),
  }
}

/** 严格只读加载并评估 `.novel/world-topology.json` 时空地理/伤势连续性护栏（Issue #116 / #151，损坏时 Fail-Closed）。 */
export async function loadAndEvaluateSpatiotemporal(
  projectPath: string,
  body: string,
  chapterNumber: number | undefined,
  readFileText: (path: string) => Promise<string>,
  options?: {
    listChapters?: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
    characterStatesPromise?: Promise<CharacterStateStore | null>
  },
): Promise<{ p0ReviewResults: NovelReviewResult[]; p1ReviewResults: NovelReviewResult[]; loadError?: string }> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const filePath = `${root}/${WORLD_TOPOLOGY_FILE}`
  let raw: string
  try {
    raw = await readFileText(filePath)
  } catch (err) {
    if (isMissingInvariantsFileError(err)) return { p0ReviewResults: [], p1ReviewResults: [] }
    return { p0ReviewResults: [], p1ReviewResults: [], loadError: toErrorMessage(err) }
  }
  let topology: WorldTopologyStore
  try {
    topology = parseWorldTopologyRaw(raw)
  } catch (err) {
    return { p0ReviewResults: [], p1ReviewResults: [], loadError: toErrorMessage(err) }
  }

  if (chapterNumber === undefined || (topology.locations.length === 0 && topology.injuryDebuffs.length === 0)) {
    return { p0ReviewResults: [], p1ReviewResults: [] }
  }

  const priorCtx = await resolvePriorChapterSpatiotemporalContext(
    projectPath,
    chapterNumber,
    topology,
    readFileText,
    options,
  )
  const report = evaluateSpatiotemporalContinuity({
    chapterNumber,
    content: body,
    topology,
    ...priorCtx,
  })

  const p0ReviewResults: NovelReviewResult[] = []
  const p1ReviewResults: NovelReviewResult[] = []
  for (const issue of report.issues) {
    const mapped: NovelReviewResult = {
      severity: issue.severity === "p0" ? "error" : issue.severity === "p1" ? "warning" : "info",
      type: "consistency_mechanical",
      message: `[时空连续性 ${issue.code}] ${issue.message}`,
      evidence: `line=${issue.line ?? 0}, character=${issue.character ?? ""}, from=${issue.from ?? ""}, to=${issue.to ?? ""}`,
      relatedMemory: WORLD_TOPOLOGY_FILE,
      suggestion:
        issue.severity === "p0"
          ? "存在时空/地理可达性或伤势恢复硬冲突，请修正行程耗时、时间锚点或角色伤势恢复周期"
          : "触发时空连续性提示，请核对章节时间推移与地理/伤势衔接",
    }
    if (issue.severity === "p0") p0ReviewResults.push(mapped)
    else p1ReviewResults.push(mapped)
  }
  return { p0ReviewResults, p1ReviewResults }
}

export function normalizeCompliancePlatform(raw: unknown): CompliancePlatform | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  return (COMPLIANCE_PLATFORMS as readonly string[]).includes(trimmed)
    ? (trimmed as CompliancePlatform)
    : undefined
}

export function normalizeCustomRedlines(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out.length > 0 ? out : undefined
}
