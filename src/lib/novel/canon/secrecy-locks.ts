// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 信息差 / 保密锁与戏剧反讽张力看板引擎（Issue #101，`.novel/secrecy-locks.json`）。
 *
 * 100% 零 LLM 场景级共现扫描器：
 * - splitDraftIntoScenes：按场景分隔符（*** / --- / === / 双空行）切分场景并保留精确 1-based 行号
 * - evaluateSecrecyLocks：在每个场景的相邻段落窗口内检测禁知见证人与秘密触发词共现，
 *   输出带行号/摘录/复核标记的疑似泄密条目，并计算读者戏剧反讽张力看板（tensionBoard）。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"
import { isDefaultMissingFileError } from "../projection-store"

export const SECRECY_LOCKS_SCHEMA_VERSION = 1 as const
export const SECRECY_LOCKS_FILE = ".novel/secrecy-locks.json"
export const DEFAULT_TENSION_THRESHOLD_CHAPTERS = 20

/** 同一场景内用于界定共现邻近段落的最大非空行跨度。 */
const MAX_SCENE_PARAGRAPH_DISTANCE = 4

/** 显式场景分隔符行（*** / ＊＊＊ / --- / === / —— / ••• / * * * / # Markdown 标题分隔）。 */
const SCENE_DIVIDER_RE =
  /^\s*(?:[*＊]{3,}|-{3,}|={3,}|—{2,}|[·•]{3,}|(?:[*＊]\s+){2,}[*＊]|#{1,6}(?:\s+.*)?)\s*$/

export type SecrecyLockStatus = "active" | "unlocked" | "retired"

export interface SecrecyLockRule {
  secretId: string
  title?: string
  description?: string
  holders: string[]
  forbiddenWitnesses: string[]
  triggerLexemes: string[]
  unlockCondition?: string
  plantedChapter?: number
  unlockedAtChapter?: number
  status?: SecrecyLockStatus
  witnessAliases?: Record<string, string[]>
}

export interface SecrecyLocksStore {
  schemaVersion: 1
  locks: SecrecyLockRule[]
  updatedAt: string
}

export interface DraftSceneLine {
  lineNumber: number
  text: string
}

export interface DraftScene {
  sceneIndex: number
  startLine: number
  endLine: number
  text: string
  lines: DraftSceneLine[]
}

export interface SecrecyLeakFinding {
  secretId: string
  title?: string
  severity: "P0" | "P1"
  witness: string
  matchedWitnessTerm: string
  matchedLexeme: string
  sceneIndex: number
  lineNumber: number
  excerpt: string
  message: string
  requiresReviewerConfirmation: true
}

export interface DramaticIronyTensionItem {
  secretId: string
  title: string
  plantedChapter: number
  heldChapters: number
  readyToDetonate: boolean
  holders: string[]
  forbiddenWitnesses: string[]
  unlockCondition?: string
  suggestion: string
}

export interface EvaluateSecrecyLocksInput {
  chapterNumber: number
  text: string
  store: SecrecyLocksStore
  tensionThresholdChapters?: number
}

export interface SecrecyLockAuditReport {
  passed: boolean
  leakCount: number
  findings: SecrecyLeakFinding[]
  tensionBoard: DramaticIronyTensionItem[]
  activeLockCount: number
}

export function createEmptySecrecyLocksStore(now = ""): SecrecyLocksStore {
  return {
    schemaVersion: SECRECY_LOCKS_SCHEMA_VERSION,
    locks: [],
    updatedAt: now,
  }
}

export function secrecyLocksFilePath(projectPath: string): string {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  return `${pp}/${SECRECY_LOCKS_FILE}`
}

function secrecyLocksLockKey(projectPath: string): string {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  return `secrecy-locks:${pp}`
}

function cleanStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function normalizeWitnessAliases(raw: unknown): Record<string, string[]> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const out: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = key.trim()
    if (!cleanKey) continue
    const list = cleanStringList(value).filter((a) => a !== cleanKey)
    if (list.length > 0) out[cleanKey] = list
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  const floored = Math.floor(value)
  return floored >= 1 ? floored : undefined
}

function asOptStr(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const t = raw.trim()
  return t.length > 0 ? t : undefined
}

function normalizeLockStatus(raw: unknown): SecrecyLockStatus | undefined {
  if (raw === "active" || raw === "unlocked" || raw === "retired") return raw
  return undefined
}

function normalizeSecrecyLockRule(raw: unknown): SecrecyLockRule | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const secretId = asOptStr(r.secretId)
  if (!secretId) return null

  const rule: SecrecyLockRule = {
    secretId,
    holders: cleanStringList(r.holders),
    forbiddenWitnesses: cleanStringList(r.forbiddenWitnesses),
    triggerLexemes: cleanStringList(r.triggerLexemes),
  }
  const title = asOptStr(r.title)
  const description = asOptStr(r.description)
  const unlockCondition = asOptStr(r.unlockCondition)
  const plantedChapter = parsePositiveInt(r.plantedChapter)
  const unlockedAtChapter = parsePositiveInt(r.unlockedAtChapter)
  const status = normalizeLockStatus(r.status)
  const witnessAliases = normalizeWitnessAliases(r.witnessAliases)
  if (title) rule.title = title
  if (description) rule.description = description
  if (unlockCondition) rule.unlockCondition = unlockCondition
  if (plantedChapter !== undefined) rule.plantedChapter = plantedChapter
  if (unlockedAtChapter !== undefined) rule.unlockedAtChapter = unlockedAtChapter
  if (status) rule.status = status
  if (witnessAliases) rule.witnessAliases = witnessAliases
  return rule
}

export function normalizeSecrecyLocksStore(raw: unknown): SecrecyLocksStore {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptySecrecyLocksStore()
  }
  const obj = raw as Record<string, unknown>
  const rawLocks = Array.isArray(obj.locks) ? obj.locks : []
  const locks: SecrecyLockRule[] = []
  for (const item of rawLocks) {
    const normalized = normalizeSecrecyLockRule(item)
    if (normalized) locks.push(normalized)
  }
  return {
    schemaVersion: SECRECY_LOCKS_SCHEMA_VERSION,
    locks,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
  }
}

const NON_MISSING_IO_RE = /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b/i

function isMissingStoreFileError(err: unknown): boolean {
  if (isDefaultMissingFileError(err)) return true
  if (err instanceof SyntaxError) return false
  const msg = toErrorMessage(err)
  return /\bNotFound\b/.test(msg) && !NON_MISSING_IO_RE.test(msg)
}

async function readSecrecyLocksUnlocked(projectPath: string): Promise<SecrecyLocksStore> {
  const filePath = secrecyLocksFilePath(projectPath)
  let raw: string
  try {
    raw = await readFile(filePath)
  } catch (err) {
    if (isMissingStoreFileError(err)) {
      logger.info("secrecy-locks", "secrecy-locks.json missing, returning empty store", {
        projectPath,
      })
      return createEmptySecrecyLocksStore()
    }
    const detail = toErrorMessage(err)
    logger.warn("secrecy-locks", "Failed to read secrecy-locks.json (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(`Failed to read ${SECRECY_LOCKS_FILE}: ${detail}`)
  }
  if (!raw || !raw.trim()) {
    return createEmptySecrecyLocksStore()
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("secrecy-locks", "Corrupt secrecy-locks.json (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(`Corrupt ${SECRECY_LOCKS_FILE}: ${detail}`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    logger.warn("secrecy-locks", "Invalid secrecy-locks.json root (fail-closed)", { projectPath })
    throw new Error(`Corrupt ${SECRECY_LOCKS_FILE}: root must be a JSON object`)
  }
  return normalizeSecrecyLocksStore(parsed)
}

async function writeSecrecyLocksUnlocked(
  projectPath: string,
  store: SecrecyLocksStore,
): Promise<void> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  await createDirectory(`${pp}/.novel`)
  const normalized = normalizeSecrecyLocksStore(store)
  const payload: SecrecyLocksStore = {
    ...normalized,
    schemaVersion: SECRECY_LOCKS_SCHEMA_VERSION,
    updatedAt: normalized.updatedAt || new Date().toISOString(),
  }
  await writeFileAtomic(secrecyLocksFilePath(projectPath), `${JSON.stringify(payload, null, 2)}\n`)
}

export async function loadSecrecyLocks(projectPath: string): Promise<SecrecyLocksStore> {
  return readSecrecyLocksUnlocked(projectPath)
}

export async function saveSecrecyLocks(
  projectPath: string,
  store: SecrecyLocksStore,
): Promise<void> {
  await withProjectLock(secrecyLocksLockKey(projectPath), async () => {
    await writeSecrecyLocksUnlocked(projectPath, store)
  })
}

export type SecrecyLockRulePatch = Partial<SecrecyLockRule> & { secretId: string }

function mergeWitnessAliases(
  existing: Record<string, string[]> | undefined,
  incoming: Record<string, string[]> | undefined,
): Record<string, string[]> | undefined {
  if (existing && incoming) return { ...existing, ...incoming }
  return incoming ?? existing
}

function mergeSecrecyLockRule(
  existing: SecrecyLockRule,
  raw: unknown,
  incoming: SecrecyLockRule,
): SecrecyLockRule {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
  const merged: SecrecyLockRule = {
    secretId: existing.secretId,
    holders: Array.isArray(rec.holders) ? incoming.holders : existing.holders,
    forbiddenWitnesses: Array.isArray(rec.forbiddenWitnesses)
      ? incoming.forbiddenWitnesses
      : existing.forbiddenWitnesses,
    triggerLexemes: Array.isArray(rec.triggerLexemes)
      ? incoming.triggerLexemes
      : existing.triggerLexemes,
  }
  const optionalKeys = [
    "title",
    "description",
    "unlockCondition",
    "plantedChapter",
    "unlockedAtChapter",
    "status",
  ] as const
  for (const key of optionalKeys) {
    const val = incoming[key] ?? existing[key]
    if (val !== undefined) {
      ;(merged as unknown as Record<string, unknown>)[key] = val
    }
  }
  const witnessAliases = mergeWitnessAliases(existing.witnessAliases, incoming.witnessAliases)
  if (witnessAliases !== undefined) merged.witnessAliases = witnessAliases
  return merged
}

export async function upsertSecrecyLocks(
  projectPath: string,
  locks: Array<SecrecyLockRule | SecrecyLockRulePatch>,
  options?: { merge?: boolean; now?: string },
): Promise<SecrecyLocksStore> {
  if (!Array.isArray(locks)) {
    throw new Error("Invalid secrecy locks payload: locks must be an array")
  }
  const validated: Array<{ raw: unknown; normalized: SecrecyLockRule }> = []
  for (let i = 0; i < locks.length; i += 1) {
    const normalized = normalizeSecrecyLockRule(locks[i])
    if (!normalized) {
      throw new Error(`Invalid secrecy lock rule at index ${i}: non-empty secretId is required`)
    }
    validated.push({ raw: locks[i], normalized })
  }

  const merge = options?.merge !== false
  return withProjectLock(secrecyLocksLockKey(projectPath), async () => {
    const existing = merge ? await readSecrecyLocksUnlocked(projectPath) : createEmptySecrecyLocksStore()
    let nextLocks: SecrecyLockRule[]
    if (!merge) {
      nextLocks = validated.map((entry) => entry.normalized)
    } else {
      const merged = [...existing.locks]
      const indexById = new Map<string, number>()
      merged.forEach((lock, idx) => indexById.set(lock.secretId, idx))
      for (const { raw, normalized } of validated) {
        const idx = indexById.get(normalized.secretId)
        if (idx !== undefined) {
          merged[idx] = mergeSecrecyLockRule(merged[idx]!, raw, normalized)
        } else {
          indexById.set(normalized.secretId, merged.length)
          merged.push(normalized)
        }
      }
      nextLocks = merged
    }

    const nextStore: SecrecyLocksStore = {
      schemaVersion: SECRECY_LOCKS_SCHEMA_VERSION,
      locks: nextLocks,
      updatedAt: options?.now ?? new Date().toISOString(),
    }
    await writeSecrecyLocksUnlocked(projectPath, nextStore)
    return nextStore
  })
}

// ── 场景切分与零 LLM 共现扫描 ─────────────────────────────────────────────

/**
 * 将草稿正文按场景分隔符（*** / --- / === / ——）或连续空行（>=2 空行）切分为场景段，
 * 保留每段精确的 1-based 行号与非空行序列，确保信息差共现检查局限在同场景范围内。
 */
export function splitDraftIntoScenes(text: string): DraftScene[] {
  if (!text || !text.trim()) return []
  const rawLines = text.split(/\r?\n/)
  const scenes: DraftScene[] = []
  let currentLines: DraftSceneLine[] = []
  let consecutiveBlankLines = 0

  const flushScene = () => {
    if (currentLines.length === 0) return
    scenes.push({
      sceneIndex: scenes.length,
      startLine: currentLines[0]!.lineNumber,
      endLine: currentLines[currentLines.length - 1]!.lineNumber,
      text: currentLines.map((l) => l.text).join("\n"),
      lines: currentLines,
    })
    currentLines = []
  }

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!
    const trimmed = line.trim()
    if (!trimmed) {
      consecutiveBlankLines += 1
      if (consecutiveBlankLines >= 2) {
        flushScene()
      }
      continue
    }
    if (SCENE_DIVIDER_RE.test(trimmed)) {
      flushScene()
      consecutiveBlankLines = 0
      continue
    }
    consecutiveBlankLines = 0
    currentLines.push({ lineNumber: i + 1, text: line })
  }
  flushScene()
  return scenes
}

export function isLockActiveAtChapter(lock: SecrecyLockRule, chapterNumber: number): boolean {
  if (lock.status === "retired" || lock.status === "unlocked") return false
  if (lock.plantedChapter !== undefined && chapterNumber < lock.plantedChapter) {
    return false
  }
  if (lock.unlockedAtChapter !== undefined && chapterNumber >= lock.unlockedAtChapter) {
    return false
  }
  return true
}

function buildExcerpt(line: string, term: string): string {
  const idx = line.indexOf(term)
  if (idx === -1) return line.trim().slice(0, 80)
  const start = Math.max(0, idx - 20)
  const end = Math.min(line.length, idx + term.length + 24)
  return line.slice(start, end).trim()
}

interface WitnessHit {
  witness: string
  matchedTerm: string
  paraIndex: number
  lineNumber: number
}

interface LexemeHit {
  lexeme: string
  paraIndex: number
  lineNumber: number
  lineText: string
}

function collectWitnessHitsInScene(
  scene: DraftScene,
  lock: SecrecyLockRule,
): WitnessHit[] {
  const hits: WitnessHit[] = []
  for (const witness of lock.forbiddenWitnesses) {
    const terms = [...new Set([witness, ...(lock.witnessAliases?.[witness] ?? [])].filter(Boolean))]
      .sort((a, b) => b.length - a.length)
    for (let p = 0; p < scene.lines.length; p += 1) {
      const entry = scene.lines[p]!
      const matchedTerm = terms.find((t) => entry.text.includes(t))
      if (matchedTerm) {
        hits.push({
          witness,
          matchedTerm,
          paraIndex: p,
          lineNumber: entry.lineNumber,
        })
      }
    }
  }
  return hits
}

function collectLexemeHitsInScene(
  scene: DraftScene,
  lock: SecrecyLockRule,
): LexemeHit[] {
  const hits: LexemeHit[] = []
  const lexemes = [...new Set(lock.triggerLexemes.filter(Boolean))]
  for (let p = 0; p < scene.lines.length; p += 1) {
    const entry = scene.lines[p]!
    for (const lexeme of lexemes) {
      if (entry.text.includes(lexeme)) {
        hits.push({
          lexeme,
          paraIndex: p,
          lineNumber: entry.lineNumber,
          lineText: entry.text,
        })
      }
    }
  }
  return hits
}

function scanSceneForLock(
  scene: DraftScene,
  lock: SecrecyLockRule,
  findings: SecrecyLeakFinding[],
): void {
  const witnessHits = collectWitnessHitsInScene(scene, lock)
  if (witnessHits.length === 0) return
  const lexemeHits = collectLexemeHitsInScene(scene, lock)
  if (lexemeHits.length === 0) return

  const bestByPair = new Map<string, { distance: number; witnessHit: WitnessHit; lexemeHit: LexemeHit }>()
  for (const w of witnessHits) {
    for (const l of lexemeHits) {
      const distance = Math.abs(w.paraIndex - l.paraIndex)
      if (distance > MAX_SCENE_PARAGRAPH_DISTANCE) continue
      const pairKey = `${w.witness}|${l.lexeme}`
      const existing = bestByPair.get(pairKey)
      if (!existing || distance < existing.distance) {
        bestByPair.set(pairKey, { distance, witnessHit: w, lexemeHit: l })
      }
    }
  }

  for (const { distance, witnessHit, lexemeHit } of bestByPair.values()) {
    const severity: "P0" | "P1" = distance <= 1 ? "P0" : "P1"
    const label = lock.title || lock.secretId
    findings.push({
      secretId: lock.secretId,
      ...(lock.title ? { title: lock.title } : {}),
      severity,
      witness: witnessHit.witness,
      matchedWitnessTerm: witnessHit.matchedTerm,
      matchedLexeme: lexemeHit.lexeme,
      sceneIndex: scene.sceneIndex,
      lineNumber: lexemeHit.lineNumber,
      excerpt: buildExcerpt(lexemeHit.lineText, lexemeHit.lexeme),
      message: `疑似信息差泄密【${label}】：禁知见证人「${witnessHit.witness}」（命中「${witnessHit.matchedTerm}」，第 ${witnessHit.lineNumber} 行）与触发词「${lexemeHit.lexeme}」（第 ${lexemeHit.lineNumber} 行）在场景 #${scene.sceneIndex + 1} 共现（跨度 ${distance} 段），请复核确认是否穿帮。`,
      requiresReviewerConfirmation: true,
    })
  }
}

function buildTensionItem(
  lock: SecrecyLockRule,
  chapterNumber: number,
  threshold: number,
): DramaticIronyTensionItem {
  const plantedChapter = lock.plantedChapter ?? 1
  const heldChapters = Math.max(0, chapterNumber - plantedChapter)
  const readyToDetonate = heldChapters >= threshold
  const title = lock.title || lock.secretId
  const unlockHint = lock.unlockCondition ? `解锁条件：${lock.unlockCondition}。` : ""
  const suggestion = readyToDetonate
    ? `秘密「${title}」已潜伏 ${heldChapters} 章（达到 ${threshold} 章引爆阈值），建议安排误会升级、近距险些败露或正式揭晓以兑现戏剧反讽张力。${unlockHint}`
    : `秘密「${title}」已潜伏 ${heldChapters} 章（距 ${threshold} 章引爆阈值还差 ${threshold - heldChapters} 章），可继续埋设试探与信息差伏笔。${unlockHint}`

  return {
    secretId: lock.secretId,
    title,
    plantedChapter,
    heldChapters,
    readyToDetonate,
    holders: [...lock.holders],
    forbiddenWitnesses: [...lock.forbiddenWitnesses],
    ...(lock.unlockCondition ? { unlockCondition: lock.unlockCondition } : {}),
    suggestion,
  }
}

/**
 * 100% 零 LLM 保密锁场景共现扫描与戏剧反讽张力看板计算入口。
 */
export function evaluateSecrecyLocks(
  input: EvaluateSecrecyLocksInput,
): SecrecyLockAuditReport {
  const scenes = splitDraftIntoScenes(input.text)
  const threshold = input.tensionThresholdChapters ?? DEFAULT_TENSION_THRESHOLD_CHAPTERS
  const activeLocks = input.store.locks.filter((lock) =>
    isLockActiveAtChapter(lock, input.chapterNumber),
  )

  const findings: SecrecyLeakFinding[] = []
  const tensionBoard: DramaticIronyTensionItem[] = []

  for (const lock of activeLocks) {
    for (const scene of scenes) {
      scanSceneForLock(scene, lock, findings)
    }
    tensionBoard.push(buildTensionItem(lock, input.chapterNumber, threshold))
  }

  tensionBoard.sort((a, b) =>
    b.heldChapters - a.heldChapters || a.secretId.localeCompare(b.secretId),
  )

  return {
    passed: findings.length === 0,
    leakCount: findings.length,
    findings,
    tensionBoard,
    activeLockCount: activeLocks.length,
  }
}
