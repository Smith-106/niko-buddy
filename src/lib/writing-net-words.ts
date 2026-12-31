// SPDX-License-Identifier: GPL-3.0-only
// 纯本地真实手打净增字数统计：按 projectPath + YYYY-MM-DD 隔离落盘 localStorage，
// 防切书串台，区分粘贴与真实手打，计算 novelConfig.chapterTargetChars 进度。

import { normalizePath } from "@/lib/path-utils"

export interface DailyNetWordRecord {
  dateKey: string
  typedAddedChars: number
  deletedChars: number
  pastedChars: number
  /** 真实手打净增（typedAddedChars - deletedChars），可为负以如实反映删改。 */
  netWords: number
  updatedAt: number
}

export interface RecordTypingDeltaInput {
  projectPath: string
  previousText: string
  nextText: string
  date?: Date | string
  /** 显式标记本次变更为剪贴板粘贴，不计入真实手打净增。 */
  isPaste?: boolean
  /** 单次正向突增超过该阈值时按粘贴/外部导入处理，默认 80 字。 */
  maxManualBurstChars?: number
}

export interface ChapterGoalProgress {
  currentWords: number
  targetChars: number
  remainingWords: number
  overTargetWords: number
  percent: number
  reached: boolean
}

type StoredNetWordLedger = Record<string, Record<string, DailyNetWordRecord>>

const STORAGE_KEY = "niko-buddy-writing-net-words-v1"
const DEFAULT_CHAPTER_TARGET_CHARS = 3000
const DEFAULT_MAX_MANUAL_BURST_CHARS = 80
const MAX_DAYS_PER_PROJECT = 60
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

function formatDateKey(date?: Date | string): string {
  if (typeof date === "string" && DATE_KEY_RE.test(date)) {
    return date
  }
  const d = date instanceof Date ? date : new Date()
  const year = d.getFullYear()
  const month = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

function normalizeProjectKey(projectPath: string): string {
  if (typeof projectPath !== "string") return ""
  const trimmed = projectPath.trim()
  if (!trimmed) return ""
  const normalized = normalizePath(trimmed).replace(/\/+$/, "")
  // 统一 Windows 盘符大小写，避免 C:/book 与 c:/book 分裂成两条账本
  return normalized.replace(/^([A-Z]):/, (_, drive: string) => `${drive.toLowerCase()}:`)
}

function countNonWhitespaceChars(text: string): number {
  if (!text) return 0
  return text.replace(/[\s\u3000]+/g, "").length
}

function createEmptyRecord(dateKey: string): DailyNetWordRecord {
  return {
    dateKey,
    typedAddedChars: 0,
    deletedChars: 0,
    pastedChars: 0,
    netWords: 0,
    updatedAt: 0,
  }
}

function sanitizeRecord(dateKey: string, raw: unknown): DailyNetWordRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyRecord(dateKey)
  }
  const obj = raw as Record<string, unknown>
  const typedAddedChars = typeof obj.typedAddedChars === "number" && Number.isFinite(obj.typedAddedChars)
    ? Math.max(0, Math.trunc(obj.typedAddedChars))
    : 0
  const deletedChars = typeof obj.deletedChars === "number" && Number.isFinite(obj.deletedChars)
    ? Math.max(0, Math.trunc(obj.deletedChars))
    : 0
  const pastedChars = typeof obj.pastedChars === "number" && Number.isFinite(obj.pastedChars)
    ? Math.max(0, Math.trunc(obj.pastedChars))
    : 0
  const updatedAt = typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt)
    ? obj.updatedAt
    : 0
  return {
    dateKey,
    typedAddedChars,
    deletedChars,
    pastedChars,
    netWords: typedAddedChars - deletedChars,
    updatedAt,
  }
}

function readLedger(): StoredNetWordLedger {
  if (typeof localStorage === "undefined") return {}
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {}
    }
    return parsed as StoredNetWordLedger
  } catch (error) {
    console.warn("[writing-net-words] Failed to read net-word ledger from localStorage:", error)
    return {}
  }
}

function pruneProjectDays(daysMap: Record<string, DailyNetWordRecord>): Record<string, DailyNetWordRecord> {
  const keys = Object.keys(daysMap).filter((k) => DATE_KEY_RE.test(k)).sort()
  if (keys.length <= MAX_DAYS_PER_PROJECT) return daysMap
  const keepKeys = keys.slice(keys.length - MAX_DAYS_PER_PROJECT)
  const pruned: Record<string, DailyNetWordRecord> = {}
  for (const key of keepKeys) {
    pruned[key] = daysMap[key]!
  }
  return pruned
}

function writeLedger(ledger: StoredNetWordLedger): void {
  if (typeof localStorage === "undefined") return
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(ledger))
  } catch (error) {
    console.warn("[writing-net-words] Failed to persist net-word ledger to localStorage:", error)
  }
}

/**
 * 读取指定项目在指定本地日期（默认当天）的手打净增字数记录。
 */
export function getDailyNetWords(projectPath: string, date?: Date | string): DailyNetWordRecord {
  const dateKey = formatDateKey(date)
  const projectKey = normalizeProjectKey(projectPath)
  if (!projectKey) return createEmptyRecord(dateKey)
  const ledger = readLedger()
  const projectDays = ledger[projectKey]
  if (!projectDays || typeof projectDays !== "object") {
    return createEmptyRecord(dateKey)
  }
  return sanitizeRecord(dateKey, projectDays[dateKey])
}

/**
 * 记录一次编辑器正文变更对应的手打净增/删改/粘贴字数，按 projectPath + YYYY-MM-DD 隔离存储。
 */
export function recordTypingDelta(input: RecordTypingDeltaInput): DailyNetWordRecord {
  const dateKey = formatDateKey(input.date)
  const projectKey = normalizeProjectKey(input.projectPath)
  if (!projectKey) return createEmptyRecord(dateKey)

  const prevChars = countNonWhitespaceChars(input.previousText)
  const nextChars = countNonWhitespaceChars(input.nextText)
  const rawDelta = nextChars - prevChars

  const ledger = readLedger()
  const projectDays = ledger[projectKey] && typeof ledger[projectKey] === "object"
    ? { ...ledger[projectKey] }
    : {}
  const current = sanitizeRecord(dateKey, projectDays[dateKey])

  if (rawDelta === 0) {
    return current
  }

  const burstLimit =
    typeof input.maxManualBurstChars === "number" && input.maxManualBurstChars > 0
      ? Math.trunc(input.maxManualBurstChars)
      : DEFAULT_MAX_MANUAL_BURST_CHARS

  let typedAddedChars = current.typedAddedChars
  let deletedChars = current.deletedChars
  let pastedChars = current.pastedChars

  if (rawDelta > 0) {
    if (input.isPaste || rawDelta > burstLimit) {
      pastedChars += rawDelta
    } else {
      typedAddedChars += rawDelta
    }
  } else {
    const absDelta = Math.abs(rawDelta)
    // #209-4：删除分支同样受 burstLimit / isPaste 保护，防止撤销大段粘贴或整章切换暴跌为巨额负数
    if (input.isPaste || absDelta > burstLimit) {
      return current
    }
    deletedChars += absDelta
  }

  const nextRecord: DailyNetWordRecord = {
    dateKey,
    typedAddedChars,
    deletedChars,
    pastedChars,
    netWords: typedAddedChars - deletedChars,
    updatedAt: Date.now(),
  }

  projectDays[dateKey] = nextRecord
  ledger[projectKey] = pruneProjectDays(projectDays)
  writeLedger(ledger)
  return nextRecord
}

/**
 * 计算当前章节正文相对 novelConfig.chapterTargetChars 的目标完成进度。
 */
export function computeChapterGoalProgress(
  currentWords: number,
  targetChars?: number | null,
): ChapterGoalProgress {
  const safeCurrent = Number.isFinite(currentWords) ? Math.max(0, Math.trunc(currentWords)) : 0
  const safeTarget =
    typeof targetChars === "number" && Number.isFinite(targetChars) && targetChars > 0
      ? Math.trunc(targetChars)
      : DEFAULT_CHAPTER_TARGET_CHARS
  const remainingWords = Math.max(0, safeTarget - safeCurrent)
  const overTargetWords = Math.max(0, safeCurrent - safeTarget)
  const percent = Math.min(100, Math.max(0, Math.round((safeCurrent / safeTarget) * 100)))
  return {
    currentWords: safeCurrent,
    targetChars: safeTarget,
    remainingWords,
    overTargetWords,
    percent,
    reached: safeCurrent >= safeTarget,
  }
}
