/**
 * source-taint-tracker.ts — MOD-09 源绑定章节收据与正史变更污点传播。
 *
 * 职责：
 *   1. 为已入库章节摘要/分片绑定来源正史哈希收据 `computeSourceReceiptHash(refs)`；
 *   2. 当上游正史变更（新增/修订/删除）使章节来源收据失效时，自动将相关章节
 *      条目标记为 `needs_review: true`（附传播原因 `taintReasons` 与脏源清单 `dirtySources`）；
 *   3. 供 `retrieval-source-pipeline.ts` 识别 `needs_review: true` 章节并降权移出前排直通注入池。
 *
 * 注意：纯 TS 同步 SHA-256，不依赖 `node:crypto` 或 WebCrypto 异步接口，保证浏览器与 Node 单测一致。
 */
import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import { isMissingFile } from "../chapter/chapter-ingest-utils"
import { withProjectLock } from "../novel-locks"

export type SourceLivenessKind = "outline" | "body"

export interface SourceCanonRef {
  sourceId: string
  versionOrHash: string
  sourceKind?: SourceLivenessKind
  chapterNumber?: number
  /** Issue #98：紧凑事实标识（替代全句 `label` 避免 450 章体积膨胀）。 */
  factId?: string
  /** Issue #98：事实内容短哈希。 */
  contentHash?: string
  /** 遗留读兼容字段（新写入不再存储整句正文）。 */
  label?: string
}

export interface SourceBoundChangeRecord {
  id: string
  sourceId: string
  sourceKind: SourceLivenessKind
  sourceHash: string
  state: "pending" | "applied"
}

export interface SourceLivenessDecision {
  id: string
  sourceId: string
  sourceKind: SourceLivenessKind
  state: "pending" | "applied"
  action: "valid" | "auto_invalidate" | "review_rollback_advised"
  reason?: "source_changed"
  expectedHash: string
  currentHash: string | null
}

export interface SourceBoundChapterEntry {
  chapterNumber: number
  chapterId?: string
  path?: string
  /** 遗留读兼容字段（新写入与压缩后改用 `summaryHash`）。 */
  summary?: string
  /** Issue #98：章节摘要内容短哈希（避免在污点账本中重复存储整章摘要全文）。 */
  summaryHash?: string
  sourceRefs: SourceCanonRef[]
  sourceReceiptHash: string
  needs_review: boolean
  taintReasons: string[]
  dirtySources: string[]
  updatedAt?: string
}

export interface SourceTaintLedger {
  version: 1
  entries: Record<string, SourceBoundChapterEntry>
}

export interface SourceTaintPropagationReport {
  checkedCount: number
  taintedChapters: number[]
  dirtySourceIds: string[]
  reasonsByChapter: Record<number, string[]>
}

const TAINT_LEDGER_FILENAME = "source-taint-ledger.json"
const RESERVED_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"])

export function sourceTaintLockKey(projectPath: string): string {
  return `source-taint:${normalizePath(projectPath).replace(/\/+$/, "")}`
}

function isValidSourceBoundEntry(value: unknown): value is SourceBoundChapterEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return typeof rec.chapterNumber === "number" && Number.isFinite(rec.chapterNumber)
}

function sanitizeSourceRefs(raw: unknown): SourceCanonRef[] {
  if (!Array.isArray(raw)) return []
  const refs: SourceCanonRef[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (typeof rec.sourceId !== "string" || rec.sourceId.length === 0) continue
    if (typeof rec.versionOrHash !== "string") continue
    const ref: SourceCanonRef = { sourceId: rec.sourceId, versionOrHash: rec.versionOrHash }
    if (rec.sourceKind === "outline" || rec.sourceKind === "body") {
      ref.sourceKind = rec.sourceKind
    }
    if (typeof rec.chapterNumber === "number" && Number.isFinite(rec.chapterNumber)) {
      ref.chapterNumber = rec.chapterNumber
    }
    if (typeof rec.factId === "string" && rec.factId.length > 0) {
      ref.factId = rec.factId
    }
    if (typeof rec.contentHash === "string" && rec.contentHash.length > 0) {
      ref.contentHash = rec.contentHash
    }
    if (typeof rec.label === "string") {
      ref.label = rec.label
    }
    refs.push(ref)
  }
  return refs
}

function sanitizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is string => typeof item === "string")
}

function sanitizeTaintEntries(rawEntries: unknown): Record<string, SourceBoundChapterEntry> {
  const result: Record<string, SourceBoundChapterEntry> = {}
  if (!rawEntries || typeof rawEntries !== "object" || Array.isArray(rawEntries)) {
    return result
  }
  for (const [key, value] of Object.entries(rawEntries as Record<string, unknown>)) {
    if (RESERVED_RECORD_KEYS.has(key)) continue
    if (!isValidSourceBoundEntry(value)) continue
    result[key] = {
      ...value,
      sourceRefs: sanitizeSourceRefs(value.sourceRefs),
      sourceReceiptHash: typeof value.sourceReceiptHash === "string" ? value.sourceReceiptHash : "",
      needs_review: Boolean(value.needs_review),
      taintReasons: sanitizeStringArray(value.taintReasons),
      dirtySources: sanitizeStringArray(value.dirtySources),
    }
  }
  return result
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const

function rotr(value: number, shift: number): number {
  return (value >>> shift) | (value << (32 - shift))
}

function sha256HexSync(input: string): string {
  const bytes = Array.from(new TextEncoder().encode(input))
  const bitLen = bytes.length * 8
  bytes.push(0x80)
  while ((bytes.length % 64) !== 56) bytes.push(0)
  const highBits = Math.floor(bitLen / 0x100000000)
  const lowBits = bitLen >>> 0
  for (let s = 24; s >= 0; s -= 8) bytes.push((highBits >>> s) & 0xff)
  for (let s = 24; s >= 0; s -= 8) bytes.push((lowBits >>> s) & 0xff)

  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
  const w = new Array<number>(64).fill(0)

  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const idx = offset + i * 4
      w[i] = ((bytes[idx]! << 24) | (bytes[idx + 1]! << 16) | (bytes[idx + 2]! << 8) | bytes[idx + 3]!) >>> 0
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3)
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, hh] = h
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e!, 6) ^ rotr(e!, 11) ^ rotr(e!, 25)
      const ch = (e! & f!) ^ (~e! & g!)
      const temp1 = (hh! + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0
      const S0 = rotr(a!, 2) ^ rotr(a!, 13) ^ rotr(a!, 22)
      const maj = (a! & b!) ^ (a! & c!) ^ (b! & c!)
      const temp2 = (S0 + maj) >>> 0
      hh = g
      g = f
      f = e
      e = (d! + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h[0] = (h[0]! + a!) >>> 0
    h[1] = (h[1]! + b!) >>> 0
    h[2] = (h[2]! + c!) >>> 0
    h[3] = (h[3]! + d!) >>> 0
    h[4] = (h[4]! + e!) >>> 0
    h[5] = (h[5]! + f!) >>> 0
    h[6] = (h[6]! + g!) >>> 0
    h[7] = (h[7]! + hh!) >>> 0
  }

  return h.map((word) => word.toString(16).padStart(8, "0")).join("")
}

function normalizeSourceRef(ref: string | SourceCanonRef): SourceCanonRef | null {
  if (typeof ref === "string") {
    const trimmed = ref.trim()
    if (!trimmed) return null
    const sep = trimmed.indexOf("@")
    if (sep > 0) {
      return { sourceId: trimmed.slice(0, sep).trim(), versionOrHash: trimmed.slice(sep + 1).trim() }
    }
    return { sourceId: trimmed, versionOrHash: trimmed }
  }
  const sourceId = String(ref.sourceId ?? "").trim()
  if (!sourceId) return null
  return {
    sourceId,
    versionOrHash: String(ref.versionOrHash ?? "").trim(),
    ...(ref.sourceKind === "outline" || ref.sourceKind === "body" ? { sourceKind: ref.sourceKind } : {}),
    ...(typeof ref.chapterNumber === "number" ? { chapterNumber: ref.chapterNumber } : {}),
    ...(ref.factId ? { factId: ref.factId } : {}),
    ...(ref.contentHash ? { contentHash: ref.contentHash } : {}),
    ...(ref.label ? { label: ref.label } : {}),
  }
}

/**
 * 确定性计算来源正史引用集合的 SHA-256 收据哈希（顺序无关、空白归一）。
 */
export function computeSourceReceiptHash(refs: readonly (string | SourceCanonRef)[]): string {
  const normalized = refs
    .map(normalizeSourceRef)
    .filter((r): r is SourceCanonRef => r !== null)
    .map((r) => `${r.sourceId}::${r.versionOrHash}::${r.chapterNumber ?? ""}`)
    .sort()
  return sha256HexSync(JSON.stringify(normalized))
}

export function createEmptySourceTaintLedger(): SourceTaintLedger {
  return { version: 1, entries: {} }
}

/** 从 ChapterSnapshot 派生用于收据绑定的确定性来源引用集合。 */
export function buildChapterSourceRefsFromSnapshot(snapshot: ChapterSnapshot): SourceCanonRef[] {
  const refs: SourceCanonRef[] = []
  const rev = String(snapshot.revision ?? 1)
  refs.push({
    sourceId: `chapter:${snapshot.chapterNumber}:snapshot`,
    versionOrHash: snapshot.snapshotId ? `${snapshot.snapshotId}@r${rev}` : `r${rev}`,
    chapterNumber: snapshot.chapterNumber,
  })
  for (const fact of snapshot.newCanonFacts ?? []) {
    const clean = fact.trim()
    if (!clean) continue
    const contentHash = sha256HexSync(clean).slice(0, 12)
    const factId = `canon_fact:${contentHash}`
    refs.push({
      sourceId: factId,
      // #139.3: 与 belief/hypothesis 一致，仅对事实净文本哈希，不拼入 ch${chapterNumber}: 前缀，防跨章复述虚假染脏
      versionOrHash: sha256HexSync(clean).slice(0, 16),
      chapterNumber: snapshot.chapterNumber,
      factId,
      contentHash,
    })
  }
  for (const belief of snapshot.beliefFacts ?? []) {
    const sig = `${belief.subject.trim()}|${belief.predicate.trim()}|${belief.object.trim()}`
    if (!sig.replace(/\|/g, "")) continue
    refs.push({
      sourceId: `belief:${sha256HexSync(sig).slice(0, 12)}`,
      versionOrHash: sha256HexSync(sig).slice(0, 16),
      chapterNumber: snapshot.chapterNumber,
    })
  }
  for (const hypo of snapshot.hypothesisFacts ?? []) {
    const sig = `${hypo.subject.trim()}|${hypo.predicate.trim()}|${hypo.object.trim()}`
    if (!sig.replace(/\|/g, "")) continue
    refs.push({
      sourceId: `hypothesis:${sha256HexSync(sig).slice(0, 12)}`,
      versionOrHash: sha256HexSync(sig).slice(0, 16),
      chapterNumber: snapshot.chapterNumber,
    })
  }
  return refs
}

/** 为已入库章节摘要/分片绑定来源正史哈希收据并清除旧污点标记。 */
export function bindChapterSourceReceipt(
  ledger: SourceTaintLedger,
  params: {
    chapterNumber: number
    chapterId?: string
    path?: string
    summary?: string
    summaryHash?: string
    sourceRefs: readonly (string | SourceCanonRef)[]
    updatedAt?: string
  },
): { ledger: SourceTaintLedger; entry: SourceBoundChapterEntry } {
  const normalizedRefs = params.sourceRefs
    .map(normalizeSourceRef)
    .filter((r): r is SourceCanonRef => r !== null)
  const sourceReceiptHash = computeSourceReceiptHash(normalizedRefs)
  const entry: SourceBoundChapterEntry = {
    chapterNumber: params.chapterNumber,
    ...(params.chapterId ? { chapterId: params.chapterId } : {}),
    ...(params.path ? { path: normalizePath(params.path) } : {}),
    ...(params.summary ? { summary: params.summary } : {}),
    ...(params.summaryHash ? { summaryHash: params.summaryHash } : {}),
    sourceRefs: normalizedRefs,
    sourceReceiptHash,
    needs_review: false,
    taintReasons: [],
    dirtySources: [],
    ...(params.updatedAt ? { updatedAt: params.updatedAt } : {}),
  }
  return {
    ledger: {
      version: 1,
      entries: {
        ...ledger.entries,
        [String(params.chapterNumber)]: entry,
      },
    },
    entry,
  }
}

/**
 * 传播上游正史变更污点：当最新正史引用与章节绑定时的哈希或版本不一致时，
 * 自动标记受影响章节条目 `needs_review: true` 并附带脏源清单与传播原因。
 */
export function propagateCanonSourceTaint(
  ledger: SourceTaintLedger,
  currentCanonRefs: readonly (string | SourceCanonRef)[],
  options?: {
    reason?: string
    changedSourceIds?: readonly string[]
    removedSourceIds?: readonly string[]
    updatedAt?: string
    /** 仅比对本次传入的引用，不把未出现在本批增量列表中的旧引用误判为已移除。 */
    onlyCheckProvidedRefs?: boolean
  },
): { ledger: SourceTaintLedger; taintedChapters: number[]; report: SourceTaintPropagationReport } {
  const currentMap = new Map<string, SourceCanonRef>()
  for (const raw of currentCanonRefs) {
    const norm = normalizeSourceRef(raw)
    if (norm) currentMap.set(norm.sourceId, norm)
  }
  const explicitDirty = new Set((options?.changedSourceIds ?? []).map((id) => id.trim()).filter(Boolean))
  const explicitRemoved = new Set((options?.removedSourceIds ?? []).map((id) => id.trim()).filter(Boolean))

  const nextEntries: Record<string, SourceBoundChapterEntry> = {}
  const taintedChapters: number[] = []
  const dirtySourceSet = new Set<string>()
  const reasonsByChapter: Record<number, string[]> = {}
  const keys = Object.keys(ledger.entries)

  for (const key of keys) {
    const entry = ledger.entries[key]!
    const dirtyForEntry = new Set<string>(entry.dirtySources)
    const reasons = new Set<string>(entry.taintReasons)
    const alignedRefs: SourceCanonRef[] = []

    for (const ref of entry.sourceRefs) {
      const latest = currentMap.get(ref.sourceId)
      if (explicitRemoved.has(ref.sourceId)) {
        dirtyForEntry.add(ref.sourceId)
        reasons.add(options?.reason ?? `上游正史「${ref.sourceId}」已被移除或失效`)
      } else if (explicitDirty.has(ref.sourceId)) {
        dirtyForEntry.add(ref.sourceId)
        reasons.add(options?.reason ?? `上游正史「${ref.sourceId}」已变更`)
        alignedRefs.push(latest ?? ref)
      } else if (!latest) {
        if (options?.onlyCheckProvidedRefs) {
          alignedRefs.push(ref)
        } else if (currentMap.size > 0) {
          dirtyForEntry.add(ref.sourceId)
          reasons.add(options?.reason ?? `上游正史「${ref.sourceId}」已被移除或失效`)
        }
      } else if (latest.versionOrHash !== ref.versionOrHash) {
        dirtyForEntry.add(ref.sourceId)
        reasons.add(
          options?.reason ??
            `上游正史「${ref.sourceId}」版本变更（${ref.versionOrHash} → ${latest.versionOrHash}）`,
        )
        alignedRefs.push(latest)
      } else {
        // 版本未变更时保留原绑定 ref（避免跨章共享 belief/hypothesis 等因 chapterNumber 不同触发虚假 hashMismatch）
        alignedRefs.push(ref)
      }
    }

    const recomputedHash = alignedRefs.length > 0 ? computeSourceReceiptHash(alignedRefs) : entry.sourceReceiptHash
    const hashMismatch = alignedRefs.length > 0 && recomputedHash !== entry.sourceReceiptHash
    const tainted = entry.needs_review || dirtyForEntry.size > 0 || hashMismatch

    if (tainted && dirtyForEntry.size === 0 && hashMismatch) {
      reasons.add(options?.reason ?? "章节来源正史收据哈希失效")
    }

    const nextEntry: SourceBoundChapterEntry = {
      ...entry,
      needs_review: tainted,
      dirtySources: [...dirtyForEntry],
      taintReasons: [...reasons],
      ...(options?.updatedAt ? { updatedAt: options.updatedAt } : {}),
    }
    nextEntries[key] = nextEntry
    if (tainted) {
      taintedChapters.push(entry.chapterNumber)
      for (const s of nextEntry.dirtySources) dirtySourceSet.add(s)
      reasonsByChapter[entry.chapterNumber] = nextEntry.taintReasons
    }
  }

  taintedChapters.sort((a, b) => a - b)
  return {
    ledger: { version: 1, entries: nextEntries },
    taintedChapters,
    report: {
      checkedCount: keys.length,
      taintedChapters,
      dirtySourceIds: [...dirtySourceSet],
      reasonsByChapter,
    },
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function hasChapterPathBoundaryMatch(normPath: string, entry: SourceBoundChapterEntry): boolean {
  const chInt = String(Number(entry.chapterNumber))
  const chapterNumPattern = new RegExp(`(^|[^a-z0-9])chapter[-_]?0*${chInt}(?=$|[^0-9])`, "i")
  const zhChapterPattern = new RegExp(`第\\s*0*${chInt}\\s*章`)
  if (chapterNumPattern.test(normPath) || zhChapterPattern.test(normPath)) {
    return true
  }
  if (entry.chapterId) {
    const idPattern = new RegExp(`(^|[^a-z0-9])${escapeRegExp(entry.chapterId.toLowerCase())}(?=$|[^a-z0-9])`)
    if (idPattern.test(normPath)) return true
  }
  return false
}

/** 在章节重命名/移动路径后重绑污点台账条目路径（完整保留 needs_review 与脏源证据）。 */
export function rebindChapterSourceTaint(
  ledger: SourceTaintLedger,
  params: {
    chapterNumber?: number
    oldPath?: string
    newPath: string
    chapterId?: string
    updatedAt?: string
  },
): { ledger: SourceTaintLedger; updated: boolean; entry: SourceBoundChapterEntry | null } {
  const normNewPath = normalizePath(params.newPath)
  if (!normNewPath) return { ledger, updated: false, entry: null }
  const normOldPath = params.oldPath ? normalizePath(params.oldPath).toLowerCase() : null

  let targetKey: string | null = null
  if (typeof params.chapterNumber === "number" && ledger.entries[String(params.chapterNumber)]) {
    targetKey = String(params.chapterNumber)
  } else if (normOldPath) {
    for (const [key, entry] of Object.entries(ledger.entries)) {
      if (entry.path && normalizePath(entry.path).toLowerCase() === normOldPath) {
        targetKey = key
        break
      }
    }
  }
  if (!targetKey) return { ledger, updated: false, entry: null }
  const existing = ledger.entries[targetKey]!
  const nextEntry: SourceBoundChapterEntry = {
    ...existing,
    path: normNewPath,
    ...(params.chapterId ? { chapterId: params.chapterId } : {}),
    ...(params.updatedAt ? { updatedAt: params.updatedAt } : {}),
  }
  return {
    ledger: {
      version: 1,
      entries: {
        ...ledger.entries,
        [targetKey]: nextEntry,
      },
    },
    updated: true,
    entry: nextEntry,
  }
}

/** 判定路径或章号在污点台账中是否被标记为 `needs_review: true`。 */
export function isChapterSourceTainted(
  ledger: SourceTaintLedger | null | undefined,
  pathOrChapter: string | number,
  hint?: { chapterNumber?: number; chapterId?: string },
): SourceBoundChapterEntry | null {
  if (!ledger) return null
  if (typeof pathOrChapter === "number") {
    const hit = ledger.entries[String(pathOrChapter)]
    return hit?.needs_review ? hit : null
  }
  const normPath = normalizePath(pathOrChapter).toLowerCase()
  const hintChapterId = hint?.chapterId?.toLowerCase()
  for (const entry of Object.values(ledger.entries)) {
    if (!entry.needs_review) continue
    if (entry.path && normalizePath(entry.path).toLowerCase() === normPath) return entry
    if (hint?.chapterNumber !== undefined && entry.chapterNumber === hint.chapterNumber) return entry
    if (hintChapterId && entry.chapterId && entry.chapterId.toLowerCase() === hintChapterId) return entry
    if (hasChapterPathBoundaryMatch(normPath, entry)) {
      return entry
    }
  }
  return null
}

export async function loadSourceTaintLedger(projectPath: string): Promise<SourceTaintLedger> {
  const filePath = `${normalizePath(projectPath)}/.novel/${TAINT_LEDGER_FILENAME}`
  try {
    const raw = await readFile(filePath)
    const parsed = JSON.parse(raw) as Partial<SourceTaintLedger>
    if (parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object" && !Array.isArray(parsed.entries)) {
      return { version: 1, entries: sanitizeTaintEntries(parsed.entries) }
    }
  } catch (err) {
    // 缺失或损坏降级为空台账，不阻断主链
    logger.warn("source-taint-tracker", "loadSourceTaintLedger failed, fallback empty", { filePath, error: toErrorMessage(err) })
  }
  return createEmptySourceTaintLedger()
}

export async function saveSourceTaintLedger(projectPath: string, ledger: SourceTaintLedger): Promise<void> {
  const pp = normalizePath(projectPath)
  await createDirectory(`${pp}/.novel`)
  const sanitized: SourceTaintLedger = {
    version: 1,
    entries: sanitizeTaintEntries(ledger.entries),
  }
  await writeFileAtomic(`${pp}/.novel/${TAINT_LEDGER_FILENAME}`, JSON.stringify(sanitized))
}

export interface CompactSourceTaintLedgerOptions {
  dryRun?: boolean
}

export interface CompactSourceTaintLedgerResult {
  compacted: boolean
  entriesChecked: number
  summariesStripped: number
  labelsStripped: number
  bytesBefore: number
  bytesAfter: number
}

function compactSourceEntry(
  entry: SourceBoundChapterEntry,
): { entry: SourceBoundChapterEntry; summaryStripped: boolean; labelsStripped: number } {
  let summaryStripped = false
  let labelsStripped = 0
  const { summary, ...restEntry } = entry
  let summaryHash = restEntry.summaryHash
  if (typeof summary === "string" && summary.length > 0) {
    summaryStripped = true
    if (!summaryHash) {
      summaryHash = sha256HexSync(summary.trim()).slice(0, 16)
    }
  }
  const nextRefs: SourceCanonRef[] = entry.sourceRefs.map((ref) => {
    if (ref.label === undefined) return ref
    labelsStripped += 1
    const { label, ...restRef } = ref
    const contentHash = restRef.contentHash ?? sha256HexSync(label.trim()).slice(0, 12)
    const factId = restRef.factId ?? (restRef.sourceId.startsWith("canon_fact:") ? restRef.sourceId : undefined)
    return {
      ...restRef,
      ...(factId ? { factId } : {}),
      contentHash,
    }
  })
  return {
    entry: {
      ...restEntry,
      ...(summaryHash ? { summaryHash } : {}),
      sourceRefs: nextRefs,
    },
    summaryStripped,
    labelsStripped,
  }
}

/**
 * Issue #98：追溯压缩 `.novel/source-taint-ledger.json`（单写者：本模块）。
 * 将遗留整章 `summary` 收口为 `summaryHash`、将 `sourceRefs[].label` 全句收口为
 * `factId` / `contentHash`，完整保留 `sourceReceiptHash` 与污点判定语义，并重存紧凑 JSON。
 */
export async function compactSourceTaintLedger(
  projectPath: string,
  opts?: CompactSourceTaintLedgerOptions,
): Promise<CompactSourceTaintLedgerResult> {
  const pp = normalizePath(projectPath)
  const filePath = `${pp}/.novel/${TAINT_LEDGER_FILENAME}`
  return withProjectLock(sourceTaintLockKey(projectPath), async () => {
    let raw: string
    try {
      raw = await readFile(filePath)
    } catch (err) {
      if (await isMissingFile(filePath, err)) {
        return { compacted: false, entriesChecked: 0, summariesStripped: 0, labelsStripped: 0, bytesBefore: 0, bytesAfter: 0 }
      }
      throw err
    }
    const bytesBefore = new TextEncoder().encode(raw).length
    const parsed = JSON.parse(raw) as Partial<SourceTaintLedger>
    const sanitizedEntries = sanitizeTaintEntries(parsed?.entries)
    const nextEntries: Record<string, SourceBoundChapterEntry> = {}
    let summariesStripped = 0
    let labelsStripped = 0
    for (const [key, entry] of Object.entries(sanitizedEntries)) {
      const result = compactSourceEntry(entry)
      nextEntries[key] = result.entry
      if (result.summaryStripped) summariesStripped += 1
      labelsStripped += result.labelsStripped
    }
    const nextLedger: SourceTaintLedger = { version: 1, entries: nextEntries }
    const serialized = JSON.stringify(nextLedger)
    const bytesAfter = new TextEncoder().encode(serialized).length
    const needsWrite = summariesStripped > 0 || labelsStripped > 0 || raw.trim() !== serialized
    if (needsWrite && !opts?.dryRun) {
      await createDirectory(`${pp}/.novel`)
      await writeFileAtomic(filePath, serialized)
    }
    return {
      compacted: needsWrite,
      entriesChecked: Object.keys(sanitizedEntries).length,
      summariesStripped,
      labelsStripped,
      bytesBefore,
      bytesAfter: needsWrite ? bytesAfter : bytesBefore,
    }
  })
}

/** 持久化更新章节重命名/移动后的污点台账路径绑定（非致命）。 */
export async function rebindChapterSourceTaintInStore(
  projectPath: string,
  params: {
    chapterNumber?: number
    oldPath?: string
    newPath: string
    chapterId?: string
    updatedAt?: string
  },
): Promise<boolean> {
  try {
    return await withProjectLock(sourceTaintLockKey(projectPath), async () => {
      const ledger = await loadSourceTaintLedger(projectPath)
      const res = rebindChapterSourceTaint(ledger, params)
      if (!res.updated) return false
      await saveSourceTaintLedger(projectPath, res.ledger)
      return true
    })
  } catch (err) {
    logger.warn("source-taint-tracker", "rebindChapterSourceTaintInStore failed (non-fatal)", { projectPath, error: toErrorMessage(err) })
    return false
  }
}

/** 章节快照删除后清理本章节条目并向下游依赖章节传播正史移除污点（非致命）。 */
export async function propagateDeletedChapterSourceTaintInStore(
  projectPath: string,
  chapterNumber: number,
  removedSourceIds: readonly string[],
  updatedAt?: string,
): Promise<boolean> {
  try {
    return await withProjectLock(sourceTaintLockKey(projectPath), async () => {
      const filePath = `${normalizePath(projectPath)}/.novel/${TAINT_LEDGER_FILENAME}`
      let ledger: SourceTaintLedger
      try {
        const raw = await readFile(filePath)
        const parsed = JSON.parse(raw) as Partial<SourceTaintLedger>
        if (!parsed || typeof parsed !== "object" || !parsed.entries || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) {
          return false
        }
        ledger = { version: 1, entries: sanitizeTaintEntries(parsed.entries) }
      } catch (err) {
        logger.warn("source-taint-tracker", "read taint ledger failed during delete propagation", { filePath, error: toErrorMessage(err) })
        return false
      }

      const chapterKey = String(chapterNumber)
      const hadOwnEntry = !RESERVED_RECORD_KEYS.has(chapterKey) && Object.prototype.hasOwnProperty.call(ledger.entries, chapterKey)
      if (hadOwnEntry) {
        delete ledger.entries[chapterKey]
      }

      let propagated = false
      if (removedSourceIds.length > 0 && Object.keys(ledger.entries).length > 0) {
        const res = propagateCanonSourceTaint(ledger, [], {
          onlyCheckProvidedRefs: true,
          removedSourceIds,
          reason: `第 ${chapterNumber} 章正史快照已删除，涉及的正史引用已失效`,
          updatedAt,
        })
        ledger = res.ledger
        propagated = res.taintedChapters.length > 0
      }

      if (!hadOwnEntry && !propagated) return false
      await saveSourceTaintLedger(projectPath, ledger)
      return true
    })
  } catch (err) {
    logger.warn("source-taint-tracker", "propagateDeletedChapterSourceTaintInStore failed (non-fatal)", { projectPath, chapterNumber, error: toErrorMessage(err) })
    return false
  }
}

/**
 * 在章节 ingest 提交并投影完成后非致命传播共享正史变更污点并绑定本章来源收据、落盘台账，返回收据哈希。
 */
export async function recordIngestSourceReceipt(
  projectPath: string,
  chapterPath: string,
  snapshot: ChapterSnapshot,
  updatedAt?: string,
  options?: {
    reason?: string
    changedSourceIds?: readonly string[]
    removedSourceIds?: readonly string[]
  },
): Promise<string> {
  const refs = buildChapterSourceRefsFromSnapshot(snapshot)
  const hash = computeSourceReceiptHash(refs)
  try {
    await withProjectLock(sourceTaintLockKey(projectPath), async () => {
      let ledger = await loadSourceTaintLedger(projectPath)
      const chapterKey = String(snapshot.chapterNumber)
      const prevEntry = ledger.entries[chapterKey]
      const nextRefIds = new Set(refs.map((ref) => ref.sourceId))
      const droppedSourceIds = prevEntry
        ? prevEntry.sourceRefs
            .map((ref) => ref.sourceId)
            .filter((id) => !id.startsWith("chapter:") && !nextRefIds.has(id))
        : []
      const combinedRemovedIds = [...(options?.removedSourceIds ?? []), ...droppedSourceIds]
      const otherKeys = Object.keys(ledger.entries).filter((key) => key !== chapterKey)
      const hasIncrementalSignals =
        refs.length > 0 ||
        Boolean(options?.changedSourceIds?.length) ||
        combinedRemovedIds.length > 0
      if (otherKeys.length > 0 && hasIncrementalSignals) {
        // 仅对本次入库章节产生的正史引用（及显式/隐式删除/变更 ID）执行污点比对，保留其他章节未在本章提及的引用，避免先序哈希覆盖误污
        ledger = propagateCanonSourceTaint(ledger, refs, {
          reason: options?.reason ?? `第 ${snapshot.chapterNumber} 章入库更新上游正史引用`,
          changedSourceIds: options?.changedSourceIds,
          removedSourceIds: combinedRemovedIds.length > 0 ? combinedRemovedIds : undefined,
          updatedAt,
          onlyCheckProvidedRefs: true,
        }).ledger
      }
      const trimmedSummary = snapshot.summary?.trim()
      const next = bindChapterSourceReceipt(ledger, {
        chapterNumber: snapshot.chapterNumber,
        chapterId: snapshot.chapterId,
        path: chapterPath,
        ...(trimmedSummary ? { summaryHash: sha256HexSync(trimmedSummary).slice(0, 16) } : {}),
        sourceRefs: refs,
        updatedAt,
      })
      await saveSourceTaintLedger(projectPath, next.ledger)
    })
  } catch (err) {
    // 非致命：单测或只读环境中不得因污点台账 IO 失败阻断 ingest
    logger.warn("source-taint-tracker", "recordIngestSourceReceipt failed (non-fatal)", { projectPath, chapterNumber: snapshot.chapterNumber, error: toErrorMessage(err) })
  }
  return hash
}

/**
 * W2-2: 来源活性判定（绑定 `sourceKind: "outline" | "body"` 哈希）：
 * - 未确认 `pending` 变更在源变更时自动失效（`auto_invalidate`）；
 * - 已应用 `applied` 变更在源变更时不静默覆盖，生成 `source_changed` 待审阅撤回建议（Draft-first）。
 */
export function evaluateSourceLivenessForPendingAndApplied(
  records: readonly SourceBoundChangeRecord[],
  currentSourceHashes: Readonly<Record<string, string>>,
): {
  invalidatedPendingIds: string[]
  advisedRollbackIds: string[]
  decisions: SourceLivenessDecision[]
} {
  const invalidatedPendingIds: string[] = []
  const advisedRollbackIds: string[] = []
  const decisions: SourceLivenessDecision[] = []

  for (const record of records) {
    const currentHash = Object.prototype.hasOwnProperty.call(currentSourceHashes, record.sourceId)
      ? currentSourceHashes[record.sourceId]!
      : null
    if (currentHash === record.sourceHash) {
      decisions.push({
        id: record.id,
        sourceId: record.sourceId,
        sourceKind: record.sourceKind,
        state: record.state,
        action: "valid",
        expectedHash: record.sourceHash,
        currentHash,
      })
      continue
    }
    if (record.state === "pending") {
      invalidatedPendingIds.push(record.id)
      decisions.push({
        id: record.id,
        sourceId: record.sourceId,
        sourceKind: record.sourceKind,
        state: record.state,
        action: "auto_invalidate",
        reason: "source_changed",
        expectedHash: record.sourceHash,
        currentHash,
      })
    } else {
      advisedRollbackIds.push(record.id)
      decisions.push({
        id: record.id,
        sourceId: record.sourceId,
        sourceKind: record.sourceKind,
        state: record.state,
        action: "review_rollback_advised",
        reason: "source_changed",
        expectedHash: record.sourceHash,
        currentHash,
      })
    }
  }

  return { invalidatedPendingIds, advisedRollbackIds, decisions }
}
