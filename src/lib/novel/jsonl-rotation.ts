// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * jsonl-rotation.ts — JSONL 有界轮转与链式哈希校验（P1-JSONL-UNBOUNDED）。
 *
 * 职责：
 *  1. 对只追加 `.jsonl` 文件（如 `.novel/audit-findings.jsonl`、`canon-legacy.jsonl`）
 *     执行行数 / 字节数双阈值有界轮转；
 *  2. 超阈时将较早切片原子归档至 `.novel/archive/<stem>-<timestamp>.jsonl`，
 *     活跃文件保留最新尾部切片（默认保留近期条目以维持幂等去重与链尾衔接），
 *     并对归档文件数执行上限裁剪；
 *  3. 提供跨归档文件与活跃文件的 `prevHash -> entryHash` SHA-256 哈希链连续性读取与校验。
 *
 * 边界：
 *  - 未触及轮转阈值时，绝不创建/扫描/清理 `.novel/archive`，保持零额外磁盘 IO；
 *  - 归档写入失败时中止（不覆写活跃文件），确保不静默丢数据。
 */

import {
  createDirectory,
  deleteFile,
  listDirectory,
  readFile,
  writeFileAtomic,
} from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { bytesToHex, logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"

export const DEFAULT_JSONL_MAX_BYTES = 512 * 1024
export const DEFAULT_JSONL_MAX_LINES = 2_000
export const DEFAULT_JSONL_RETAIN_LINES = 200
export const DEFAULT_JSONL_MAX_ARCHIVES = 10

const UTF8_ENCODER = new TextEncoder()

export interface JsonlRotationOptions {
  /** 触发轮转的单文件字节上限（默认 512 KiB）。 */
  maxBytes?: number
  /** 触发轮转的单文件行数上限（默认 2000 行）。 */
  maxLines?: number
  /** 轮转后保留在活跃文件尾部的最大行数（默认取默认/半窗，设为 0 则全量移入归档）。 */
  retainLines?: number
  /** `.novel/archive` 下同前缀归档文件保留上限（默认 10 个）。 */
  maxArchives?: number
}

export interface JsonlRotationPlan {
  rotated: boolean
  archiveChunks: Array<{ lines: string[]; content: string }>
  activeLines: string[]
  activeContent: string
  archivedCount: number
  retainedCount: number
}

export interface JsonlRotationFsDeps {
  createDirectory: (path: string) => Promise<void>
  readFile: (path: string) => Promise<string>
  writeFileAtomic: (path: string, contents: string) => Promise<void>
  listDirectory: (path: string) => Promise<FileNode[]>
  deleteFile: (path: string) => Promise<void>
}

export interface WriteJsonlWithRotationParams extends JsonlRotationOptions {
  filePath: string
  archiveDir: string
  stem: string
  lines: readonly string[]
  /** 是否自动确保活跃文件父目录存在（默认 true；调用方已 createDirectory 时可设 false）。 */
  ensureActiveDir?: boolean
  now?: () => Date
  deps?: Partial<JsonlRotationFsDeps>
}

export interface WriteJsonlWithRotationResult {
  rotated: boolean
  archivedCount: number
  retainedCount: number
  archivePathsWritten: string[]
  prunedArchivePaths: string[]
}

export interface AuditHashChainVerifyResult {
  valid: boolean
  verifiedCount: number
  lastHash: string
  errorIndex?: number
  errorReason?: string
}

function defaultFsDeps(): JsonlRotationFsDeps {
  return {
    createDirectory,
    readFile,
    writeFileAtomic,
    listDirectory: (dirPath) => listDirectory(dirPath, { maxDepth: 1 }),
    deleteFile: (targetPath) => deleteFile(targetPath),
  }
}

function parentDir(filePath: string): string {
  const normalized = normalizePath(filePath)
  const idx = normalized.lastIndexOf("/")
  return idx > 0 ? normalized.slice(0, idx) : "."
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** 拆分为非空 JSONL 行列表，保留行内原始 JSON 文本以保证哈希字节一致。 */
export function splitJsonlLines(content: string): string[] {
  if (!content) return []
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

/** 将 JSONL 行序列格式化为以换行结尾的标准文本。 */
export function formatJsonlLines(lines: readonly string[]): string {
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`
}

/** 计算给定 JSONL 行序列落盘后的精确 UTF-8 字节数。 */
export function measureJsonlBytes(lines: readonly string[]): number {
  if (lines.length === 0) return 0
  return UTF8_ENCODER.encode(formatJsonlLines(lines)).length
}

/** 生成跨平台安全的 UTC 归档时间戳（不含 Windows 非法字符 `:`）。 */
export function formatArchiveTimestamp(date: Date = new Date()): string {
  const yyyy = String(date.getUTCFullYear()).padStart(4, "0")
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0")
  const dd = String(date.getUTCDate()).padStart(2, "0")
  const hh = String(date.getUTCHours()).padStart(2, "0")
  const min = String(date.getUTCMinutes()).padStart(2, "0")
  const ss = String(date.getUTCSeconds()).padStart(2, "0")
  const ms = String(date.getUTCMilliseconds()).padStart(3, "0")
  return `${yyyy}${mm}${dd}T${hh}${min}${ss}${ms}Z`
}

function parseArchiveSortKey(
  fileName: string,
  stem: string,
): { ts: string; seq: number } | null {
  const strictRe = new RegExp(
    `^${escapeRegExp(stem)}-(\\d{8}T\\d{9}Z)(?:-(\\d+))?\\.jsonl$`,
  )
  const strictMatch = strictRe.exec(fileName)
  if (strictMatch) {
    return {
      ts: strictMatch[1],
      seq: strictMatch[2] ? Number.parseInt(strictMatch[2], 10) : 0,
    }
  }
  const fallbackRe = new RegExp(`^${escapeRegExp(stem)}-(.+)\\.jsonl$`)
  const fallbackMatch = fallbackRe.exec(fileName)
  if (!fallbackMatch) return null
  return { ts: fallbackMatch[1], seq: 0 }
}

/** 按时间从早到晚筛选并排序 `.novel/archive` 下指定前缀的归档文件。 */
export function sortArchiveFiles(
  entries: readonly FileNode[],
  archiveDir: string,
  stem: string,
): Array<{ name: string; path: string }> {
  const baseDir = normalizePath(archiveDir).replace(/\/+$/, "")
  return entries
    .filter((entry) => !entry.is_dir && parseArchiveSortKey(entry.name, stem) !== null)
    .sort((a, b) => {
      const ka = parseArchiveSortKey(a.name, stem)!
      const kb = parseArchiveSortKey(b.name, stem)!
      const tsCmp = ka.ts.localeCompare(kb.ts)
      if (tsCmp !== 0) return tsCmp
      return ka.seq - kb.seq
    })
    .map((entry) => ({
      name: entry.name,
      path: `${baseDir}/${entry.name}`,
    }))
}

function buildArchiveChunks(
  archivedLines: readonly string[],
  maxLines: number,
  maxBytes: number,
): Array<{ lines: string[]; content: string }> {
  if (archivedLines.length === 0) return []
  const chunks: Array<{ lines: string[]; content: string }> = []
  let current: string[] = []
  let currentBytes = 0

  for (const line of archivedLines) {
    const lineBytes = UTF8_ENCODER.encode(`${line}\n`).length
    const wouldExceedLines = current.length + 1 > maxLines
    const wouldExceedBytes = current.length > 0 && currentBytes + lineBytes > maxBytes
    if (wouldExceedLines || wouldExceedBytes) {
      chunks.push({ lines: current, content: formatJsonlLines(current) })
      current = []
      currentBytes = 0
    }
    current.push(line)
    currentBytes += lineBytes
  }

  if (current.length > 0) {
    chunks.push({ lines: current, content: formatJsonlLines(current) })
  }
  return chunks
}

/**
 * 纯规划函数：按行数与字节数双上限计算是否需要轮转及分片结果。
 */
export function planJsonlRotation(
  rawLines: readonly string[],
  options: JsonlRotationOptions = {},
): JsonlRotationPlan {
  const lines = rawLines.map((l) => l.trim()).filter((l) => l.length > 0)
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_JSONL_MAX_BYTES))
  const maxLines = Math.max(1, Math.floor(options.maxLines ?? DEFAULT_JSONL_MAX_LINES))

  const totalBytes = measureJsonlBytes(lines)
  if (lines.length <= maxLines && totalBytes <= maxBytes) {
    return {
      rotated: false,
      archiveChunks: [],
      activeLines: lines,
      activeContent: formatJsonlLines(lines),
      archivedCount: 0,
      retainedCount: lines.length,
    }
  }

  const defaultRetain = Math.min(
    DEFAULT_JSONL_RETAIN_LINES,
    Math.max(1, Math.floor(maxLines / 2)),
  )
  const requestedRetain =
    options.retainLines === undefined
      ? defaultRetain
      : Math.max(0, Math.floor(options.retainLines))

  let splitIndex: number
  if (requestedRetain === 0 || (lines.length === 1 && totalBytes > maxBytes)) {
    splitIndex = lines.length
  } else {
    let retainCount = Math.min(requestedRetain, maxLines, Math.max(1, lines.length - 1))
    // 尾部切片若仍超过 maxBytes，逐步收缩至多剩最新 1 行以守住活跃文件体量与链尾衔接
    while (
      retainCount > 1 &&
      measureJsonlBytes(lines.slice(lines.length - retainCount)) > maxBytes
    ) {
      retainCount -= 1
    }
    splitIndex = lines.length - retainCount
  }

  const archivedLines = lines.slice(0, splitIndex)
  const activeLines = lines.slice(splitIndex)
  const archiveChunks = buildArchiveChunks(archivedLines, maxLines, maxBytes)

  return {
    rotated: true,
    archiveChunks,
    activeLines,
    activeContent: formatJsonlLines(activeLines),
    archivedCount: archivedLines.length,
    retainedCount: activeLines.length,
  }
}

/** 计算链式审计条目哈希：`SHA-256(prevHash + "|" + payload)`（hex 小写）。 */
export async function computeJsonlEntryHash(
  payload: string,
  prevHash: string,
): Promise<string> {
  const data = UTF8_ENCODER.encode(`${prevHash}|${payload}`)
  const digest = await crypto.subtle.digest("SHA-256", data)
  return bytesToHex(new Uint8Array(digest))
}

/**
 * 校验有序 JSONL 行序列（可拼接「最老归档 -> 最新归档 -> 活跃文件」）的链式哈希连续性。
 * 若超出 `maxArchives` 淘汰了包含 `"GENESIS"` 的最老切片，调用方应将首个幸存记录的
 * `prevHash` 作为 `initialPrevHash` 传入以连续校验剩余切片链。
 */
export async function verifyAuditHashChain(
  rawLines: readonly string[],
  initialPrevHash = "GENESIS",
): Promise<AuditHashChainVerifyResult> {
  const lines = rawLines.map((l) => l.trim()).filter((l) => l.length > 0)
  let expectedPrevHash = initialPrevHash

  for (let i = 0; i < lines.length; i += 1) {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(lines[i]) as Record<string, unknown>
    } catch (err) {
      logger.warn("jsonl-rotation", "verifyAuditHashChain JSON.parse failed", { index: i, error: toErrorMessage(err) })
      return {
        valid: false,
        verifiedCount: i,
        lastHash: expectedPrevHash,
        errorIndex: i,
        errorReason: "JSON 解析失败",
      }
    }

    const entryHash = parsed.entryHash
    const prevHash = parsed.prevHash
    if (typeof prevHash !== "string" || typeof entryHash !== "string" || !entryHash) {
      return {
        valid: false,
        verifiedCount: i,
        lastHash: expectedPrevHash,
        errorIndex: i,
        errorReason: "缺少 prevHash 或 entryHash",
      }
    }
    if (prevHash !== expectedPrevHash) {
      return {
        valid: false,
        verifiedCount: i,
        lastHash: expectedPrevHash,
        errorIndex: i,
        errorReason: `prevHash 断链：期望 ${expectedPrevHash}，实际 ${prevHash}`,
      }
    }

    const { entryHash: _omit, ...basePayload } = parsed
    const computed = await computeJsonlEntryHash(JSON.stringify(basePayload), prevHash)
    if (computed !== entryHash) {
      return {
        valid: false,
        verifiedCount: i,
        lastHash: expectedPrevHash,
        errorIndex: i,
        errorReason: `entryHash 摘要不匹配：期望 ${computed}，实际 ${entryHash}`,
      }
    }

    expectedPrevHash = entryHash
  }

  return {
    valid: true,
    verifiedCount: lines.length,
    lastHash: expectedPrevHash,
  }
}

/**
 * 当活跃文件为空时，从 `.novel/archive` 最新归档尾部回溯最后一条有效 `entryHash`。
 */
export async function readLatestArchiveEntryHash(
  archiveDir: string,
  stem: string,
  depsOverrides?: Partial<JsonlRotationFsDeps>,
): Promise<string> {
  const deps = { ...defaultFsDeps(), ...depsOverrides }
  const entries = await deps.listDirectory(archiveDir).catch((err) => { logger.warn("jsonl-rotation", "listDirectory archiveDir failed, fallback empty", { archiveDir, error: toErrorMessage(err) }); return [] as FileNode[] })
  const sorted = sortArchiveFiles(entries, archiveDir, stem)
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const content = await deps.readFile(sorted[i].path).catch((err) => { logger.warn("jsonl-rotation", "readFile archive failed, fallback empty", { path: sorted[i].path, error: toErrorMessage(err) }); return "" })
    const lines = splitJsonlLines(content)
    for (let j = lines.length - 1; j >= 0; j -= 1) {
      try {
        const parsed = JSON.parse(lines[j]) as { entryHash?: unknown }
        if (typeof parsed.entryHash === "string" && parsed.entryHash.length > 0) {
          return parsed.entryHash
        }
      } catch (err) {
        // 跳过损坏行继续向前查找
        logger.warn("jsonl-rotation", "skip malformed archive jsonl line", { path: sorted[i].path, lineIndex: j, error: toErrorMessage(err) })
      }
    }
  }
  return "GENESIS"
}

function nextUniqueArchiveName(
  stem: string,
  timestamp: string,
  takenNames: Set<string>,
): string {
  const primary = `${stem}-${timestamp}.jsonl`
  if (!takenNames.has(primary)) {
    takenNames.add(primary)
    return primary
  }
  let seq = 1
  while (true) {
    const candidate = `${stem}-${timestamp}-${String(seq).padStart(2, "0")}.jsonl`
    if (!takenNames.has(candidate)) {
      takenNames.add(candidate)
      return candidate
    }
    seq += 1
  }
}

/**
 * 写入 JSONL 并在超限时原子轮转旧切片至 `.novel/archive/<stem>-<timestamp>.jsonl`。
 */
export async function writeJsonlWithRotation(
  params: WriteJsonlWithRotationParams,
): Promise<WriteJsonlWithRotationResult> {
  const deps = { ...defaultFsDeps(), ...params.deps }
  const filePath = normalizePath(params.filePath)
  const archiveDir = normalizePath(params.archiveDir).replace(/\/+$/, "")
  const maxArchives = Math.max(
    1,
    Math.floor(params.maxArchives ?? DEFAULT_JSONL_MAX_ARCHIVES),
  )

  const plan = planJsonlRotation(params.lines, params)
  if (params.ensureActiveDir !== false) {
    await deps.createDirectory(parentDir(filePath))
  }

  if (!plan.rotated) {
    await deps.writeFileAtomic(filePath, plan.activeContent)
    return {
      rotated: false,
      archivedCount: 0,
      retainedCount: plan.retainedCount,
      archivePathsWritten: [],
      prunedArchivePaths: [],
    }
  }

  await deps.createDirectory(archiveDir)
  const existingEntries = await deps.listDirectory(archiveDir).catch((err) => { logger.warn("jsonl-rotation", "listDirectory archiveDir failed during rotation, fallback empty", { archiveDir, error: toErrorMessage(err) }); return [] as FileNode[] })
  const takenNames = new Set(existingEntries.map((entry) => entry.name))
  const timestamp = formatArchiveTimestamp((params.now ?? (() => new Date()))())

  // 先落盘归档切片，再原子替换活跃文件，保证任一步失败不截断历史记录
  const archivePathsWritten: string[] = []
  const newEntries: FileNode[] = []
  for (const chunk of plan.archiveChunks) {
    const name = nextUniqueArchiveName(params.stem, timestamp, takenNames)
    const targetPath = `${archiveDir}/${name}`
    await deps.writeFileAtomic(targetPath, chunk.content)
    archivePathsWritten.push(targetPath)
    newEntries.push({ name, path: targetPath, is_dir: false })
  }

  await deps.writeFileAtomic(filePath, plan.activeContent)

  const allSorted = sortArchiveFiles([...existingEntries, ...newEntries], archiveDir, params.stem)
  const excessCount = Math.max(0, allSorted.length - maxArchives)
  const prunedArchivePaths: string[] = []
  for (let i = 0; i < excessCount; i += 1) {
    try {
      await deps.deleteFile(allSorted[i].path)
      prunedArchivePaths.push(allSorted[i].path)
    } catch (err) {
      // 归档裁剪属 best-effort，不反向推翻已成功的活跃写入
      logger.warn("jsonl-rotation", "prune old archive file failed (non-fatal)", { path: allSorted[i].path, error: toErrorMessage(err) })
    }
  }

  return {
    rotated: true,
    archivedCount: plan.archivedCount,
    retainedCount: plan.retainedCount,
    archivePathsWritten,
    prunedArchivePaths,
  }
}
