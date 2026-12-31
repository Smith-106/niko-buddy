// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Edit-Delta 零配置确定性 Diff 挖掘器（#190.1）。
 *
 * - 复用既有 `fast-diff` 依赖，纯函数对比单章修订前→后文本，提取：
 *   1. 高频删除词/短语（deleted_phrase）
 *   2. 局部固定替换对（replacement_pair）
 *   3. 句长变化倾向（sentence_length_shift）
 * - 仅当同一模式跨章累计出现 >= 3 次时产出 `EditDeltaCandidate[]`；
 * - 挖掘阶段绝不写盘；仅在用户显式点击「采纳」调用
 *   `acceptEditDeltaCandidateToUserMemory` 时，严格经由 `src/lib/user-memory/store.ts`
 *   执行 `loadUserMemory(filePath, { strict: true }) -> addPreference -> saveUserMemory`
 *   原子落盘，读取损坏或失败时 fail-loud 拒绝覆写。
 */

import fastDiff from "fast-diff"
import { withProjectLock } from "@/lib/project-mutex"
import { normalizePath } from "@/lib/path-utils"
import {
  addPreference,
  findPreferenceByKey,
  getDefaultUserMemoryPath,
  loadUserMemory,
  saveUserMemory,
  updatePreference,
} from "./store"
import { invalidateUserMemoryCache } from "./session"
import type { PreferenceCategory, UserPreference } from "./types"

export type EditDeltaKind = "deleted_phrase" | "replacement_pair" | "sentence_length_shift"

export type SentenceLengthDirection = "shorter" | "longer"

export interface EditReplacementPair {
  readonly from: string
  readonly to: string
}

export interface SentenceLengthDelta {
  readonly beforeAvgChars: number
  readonly afterAvgChars: number
  readonly deltaChars: number
  readonly direction: SentenceLengthDirection
}

export interface ChapterEditDelta {
  readonly chapterKey: string
  readonly deletedPhrases: readonly string[]
  readonly replacementPairs: readonly EditReplacementPair[]
  readonly sentenceLengthDelta: SentenceLengthDelta | null
}

export interface EditDeltaCandidate {
  readonly id: string
  readonly kind: EditDeltaKind
  readonly category: PreferenceCategory
  readonly preferenceKey: string
  readonly preferenceValue: string
  readonly sourceTerm?: string
  readonly targetTerm?: string
  readonly lengthDirection?: SentenceLengthDirection
  readonly avgDeltaChars?: number
  readonly occurrenceCount: number
  readonly chapterKeys: readonly string[]
}

export interface AggregateEditDeltaOptions {
  /** 跨章最低出现阈值；低于 3 时强制按 3 执行，防噪声误升格 */
  readonly minOccurrences?: number
}

export interface AcceptEditDeltaResult {
  readonly preference: UserPreference
  readonly filePath: string
  readonly alreadyExisted: boolean
}

const MIN_CROSS_CHAPTER_THRESHOLD = 3
const MAX_DIFF_CHARS = 50_000
const MIN_PHRASE_LEN = 2
const MAX_DELETED_PHRASE_LEN = 10
const MAX_REPLACEMENT_PHRASE_LEN = 12
const MIN_SENTENCE_COUNT = 2
const MIN_SENTENCE_DELTA_CHARS = 4
const MIN_SENTENCE_DELTA_RATIO = 0.12

const EDGE_PUNCT_RE = /^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu
const SENTENCE_BREAK_RE = /[。！？!?;；\r\n]/
const SPLIT_TOKEN_RE = /[\s,，、:：;；()（）[\]【】"“”'‘’《》<>—…·]+/
const SENTENCE_SPLIT_RE = /[。！？!?;；\r\n]+/
const CONTENT_CHAR_RE = /[\u4e00-\u9fffA-Za-z0-9]/g
const PURE_NUMBER_RE = /^\d+$/

function normalizePhrase(raw: string): string {
  return raw.replace(EDGE_PUNCT_RE, "").trim()
}

function isValidPhrase(text: string, maxLen: number): boolean {
  if (text.length < MIN_PHRASE_LEN || text.length > maxLen) return false
  if (SENTENCE_BREAK_RE.test(text)) return false
  if (PURE_NUMBER_RE.test(text)) return false
  return /[\u4e00-\u9fffA-Za-z]/.test(text)
}

function extractDeletedTokens(rawDeleted: string, out: Set<string>): void {
  if (SENTENCE_BREAK_RE.test(rawDeleted)) return
  const parts = rawDeleted.split(SPLIT_TOKEN_RE)
  for (const part of parts) {
    const cleaned = normalizePhrase(part)
    if (isValidPhrase(cleaned, MAX_DELETED_PHRASE_LEN)) {
      out.add(cleaned)
    }
  }
}

function tryBuildReplacementPair(rawFrom: string, rawTo: string): EditReplacementPair | null {
  if (SENTENCE_BREAK_RE.test(rawFrom) || SENTENCE_BREAK_RE.test(rawTo)) return null
  const from = normalizePhrase(rawFrom)
  const to = normalizePhrase(rawTo)
  if (!isValidPhrase(from, MAX_REPLACEMENT_PHRASE_LEN)) return null
  if (!isValidPhrase(to, MAX_REPLACEMENT_PHRASE_LEN)) return null
  if (from === to) return null
  return { from, to }
}

function computeAvgSentenceChars(text: string): { count: number; avgChars: number } {
  const segments = text.split(SENTENCE_SPLIT_RE)
  let count = 0
  let totalChars = 0
  for (const seg of segments) {
    const matches = seg.match(CONTENT_CHAR_RE)
    if (matches && matches.length > 0) {
      count += 1
      totalChars += matches.length
    }
  }
  return {
    count,
    avgChars: count > 0 ? totalChars / count : 0,
  }
}

function computeSentenceLengthDelta(beforeText: string, afterText: string): SentenceLengthDelta | null {
  const before = computeAvgSentenceChars(beforeText)
  const after = computeAvgSentenceChars(afterText)
  if (before.count < MIN_SENTENCE_COUNT || after.count < MIN_SENTENCE_COUNT) {
    return null
  }
  const deltaChars = after.avgChars - before.avgChars
  const absDelta = Math.abs(deltaChars)
  const ratio = absDelta / Math.max(before.avgChars, 1)
  if (absDelta < MIN_SENTENCE_DELTA_CHARS || ratio < MIN_SENTENCE_DELTA_RATIO) {
    return null
  }
  return {
    beforeAvgChars: Number(before.avgChars.toFixed(2)),
    afterAvgChars: Number(after.avgChars.toFixed(2)),
    deltaChars: Number(deltaChars.toFixed(2)),
    direction: deltaChars < 0 ? "shorter" : "longer",
  }
}

const MAX_CLUSTER_BRIDGE_LEN = 1
const BRIDGE_BREAK_RE = /[\s\p{P}\p{S}\r\n]/u

interface DiffCluster {
  readonly rawFrom: string
  readonly rawTo: string
  readonly hasDelete: boolean
  readonly hasInsert: boolean
}

function isBridgeEqualSegment(diff: fastDiff.Diff | undefined, next: fastDiff.Diff | undefined): boolean {
  if (!diff || !next) return false
  if (diff[0] !== fastDiff.EQUAL || next[0] === fastDiff.EQUAL) return false
  if (diff[1].length === 0 || diff[1].length > MAX_CLUSTER_BRIDGE_LEN) return false
  return !BRIDGE_BREAK_RE.test(diff[1])
}

/**
 * 将 `fast-diff` 产出的字符级片段按「局部编辑簇」归组：
 * 仅允许桥接单字（长度 === 1）且无标点空白的共享字（例如 `"不禁" -> "忍不住"` 共享 `"不"`），
 * 还原真实中文词/短语级替换对，避免跨越完整双字词粘连不相关编辑。
 */
function groupLocalEditClusters(diffs: readonly fastDiff.Diff[]): DiffCluster[] {
  const clusters: DiffCluster[] = []
  let i = 0

  while (i < diffs.length) {
    if (diffs[i][0] === fastDiff.EQUAL) {
      i += 1
      continue
    }

    let rawFrom = ""
    let rawTo = ""
    let hasDelete = false
    let hasInsert = false

    while (i < diffs.length) {
      const [op, text] = diffs[i]
      if (op === fastDiff.DELETE) {
        rawFrom += text
        hasDelete = true
        i += 1
        continue
      }
      if (op === fastDiff.INSERT) {
        rawTo += text
        hasInsert = true
        i += 1
        continue
      }
      if (isBridgeEqualSegment(diffs[i], diffs[i + 1])) {
        rawFrom += text
        rawTo += text
        i += 1
        continue
      }
      break
    }

    clusters.push({ rawFrom, rawTo, hasDelete, hasInsert })
  }

  return clusters
}

/**
 * 纯函数：对比单章修订前与修订后正文，确定性提取删除词/短语、固定替换对及句长变化倾向。
 */
export function extractChapterEditDeltas(
  beforeText: string,
  afterText: string,
  chapterKey: string,
): ChapterEditDelta {
  const normalizedKey = chapterKey.trim()
  if (
    !normalizedKey ||
    beforeText === afterText ||
    !beforeText.trim() ||
    !afterText.trim() ||
    beforeText.length > MAX_DIFF_CHARS ||
    afterText.length > MAX_DIFF_CHARS
  ) {
    return {
      chapterKey: normalizedKey,
      deletedPhrases: [],
      replacementPairs: [],
      sentenceLengthDelta: null,
    }
  }

  const diffs = fastDiff(beforeText, afterText)
  const clusters = groupLocalEditClusters(diffs)
  const deletedSet = new Set<string>()
  const pairMap = new Map<string, EditReplacementPair>()

  for (const cluster of clusters) {
    if (cluster.hasDelete && cluster.hasInsert) {
      const pair = tryBuildReplacementPair(cluster.rawFrom, cluster.rawTo)
      if (pair) {
        pairMap.set(`${pair.from}->${pair.to}`, pair)
      } else {
        extractDeletedTokens(cluster.rawFrom, deletedSet)
      }
      continue
    }

    if (cluster.hasDelete) {
      extractDeletedTokens(cluster.rawFrom, deletedSet)
    }
  }

  return {
    chapterKey: normalizedKey,
    deletedPhrases: [...deletedSet].sort(),
    replacementPairs: [...pairMap.values()].sort((a, b) =>
      `${a.from}->${a.to}`.localeCompare(`${b.from}->${b.to}`),
    ),
    sentenceLengthDelta: computeSentenceLengthDelta(beforeText, afterText),
  }
}

function addChapterKey(map: Map<string, Set<string>>, key: string, chapterKey: string): void {
  let set = map.get(key)
  if (!set) {
    set = new Set<string>()
    map.set(key, set)
  }
  set.add(chapterKey)
}

function buildDeletedPhraseCandidates(
  deletedChapters: Map<string, Set<string>>,
  threshold: number,
): EditDeltaCandidate[] {
  const out: EditDeltaCandidate[] = []
  for (const [term, chapters] of deletedChapters.entries()) {
    if (chapters.size < threshold) continue
    const chapterKeys = [...chapters].sort()
    out.push({
      id: `del:${term}`,
      kind: "deleted_phrase",
      category: "vocabulary",
      preferenceKey: `avoid_words:edit_delta:${term}`,
      preferenceValue: term,
      sourceTerm: term,
      occurrenceCount: chapterKeys.length,
      chapterKeys,
    })
  }
  return out
}

function buildReplacementCandidates(
  pairChapters: Map<string, { pair: EditReplacementPair; chapters: Set<string> }>,
  threshold: number,
): EditDeltaCandidate[] {
  const out: EditDeltaCandidate[] = []
  for (const { pair, chapters } of pairChapters.values()) {
    if (chapters.size < threshold) continue
    const chapterKeys = [...chapters].sort()
    out.push({
      id: `rep:${pair.from}->${pair.to}`,
      kind: "replacement_pair",
      category: "vocabulary",
      preferenceKey: `replace_phrase:${pair.from}->${pair.to}`,
      preferenceValue: `${pair.from} -> ${pair.to}`,
      sourceTerm: pair.from,
      targetTerm: pair.to,
      occurrenceCount: chapterKeys.length,
      chapterKeys,
    })
  }
  return out
}

function buildSentenceLengthCandidates(
  lengthEntries: Map<SentenceLengthDirection, Map<string, number>>,
  threshold: number,
): EditDeltaCandidate[] {
  const out: EditDeltaCandidate[] = []
  for (const [direction, chapterMap] of lengthEntries.entries()) {
    if (chapterMap.size < threshold) continue
    const chapterKeys = [...chapterMap.keys()].sort()
    const totalAbs = [...chapterMap.values()].reduce((acc, v) => acc + Math.abs(v), 0)
    const avgDeltaChars = Math.max(1, Math.round(totalAbs / chapterMap.size))
    out.push({
      id: `len:${direction}`,
      kind: "sentence_length_shift",
      category: "style",
      preferenceKey: "style_tendency:sentence_length",
      preferenceValue: direction === "shorter" ? "prefer_shorter_sentences" : "prefer_longer_sentences",
      lengthDirection: direction,
      avgDeltaChars,
      occurrenceCount: chapterKeys.length,
      chapterKeys,
    })
  }
  return out
}

/**
 * 纯函数：跨章聚合编辑信号，仅当同一模式在不同章节累计出现 >= 3 次时产出候选。
 */
export function aggregateEditDeltaCandidates(
  deltas: readonly ChapterEditDelta[],
  options: AggregateEditDeltaOptions = {},
): EditDeltaCandidate[] {
  const requested = typeof options.minOccurrences === "number" ? Math.floor(options.minOccurrences) : MIN_CROSS_CHAPTER_THRESHOLD
  const threshold = Math.max(MIN_CROSS_CHAPTER_THRESHOLD, requested)

  const deletedChapters = new Map<string, Set<string>>()
  const pairChapters = new Map<string, { pair: EditReplacementPair; chapters: Set<string> }>()
  const lengthEntries = new Map<SentenceLengthDirection, Map<string, number>>()

  for (const delta of deltas) {
    const chapterKey = delta.chapterKey.trim()
    if (!chapterKey) continue

    for (const phrase of delta.deletedPhrases) {
      addChapterKey(deletedChapters, phrase, chapterKey)
    }

    for (const pair of delta.replacementPairs) {
      const pairKey = `${pair.from}->${pair.to}`
      let entry = pairChapters.get(pairKey)
      if (!entry) {
        entry = { pair, chapters: new Set<string>() }
        pairChapters.set(pairKey, entry)
      }
      entry.chapters.add(chapterKey)
    }

    if (delta.sentenceLengthDelta) {
      const dir = delta.sentenceLengthDelta.direction
      let dirMap = lengthEntries.get(dir)
      if (!dirMap) {
        dirMap = new Map<string, number>()
        lengthEntries.set(dir, dirMap)
      }
      dirMap.set(chapterKey, delta.sentenceLengthDelta.deltaChars)
    }
  }

  const candidates = [
    ...buildDeletedPhraseCandidates(deletedChapters, threshold),
    ...buildReplacementCandidates(pairChapters, threshold),
    ...buildSentenceLengthCandidates(lengthEntries, threshold),
  ]

  return candidates.sort((a, b) => b.occurrenceCount - a.occurrenceCount || a.id.localeCompare(b.id))
}

function buildPreferenceLabel(candidate: EditDeltaCandidate): string {
  return `edit-delta:${candidate.kind}`
}

/**
 * 显式采纳候选并原子落盘至 `.novel/user-memory.json`。
 *
 * 严格遵循单写者 RMW 契约：
 * `loadUserMemory(filePath, { strict: true }) -> addPreference -> saveUserMemory`
 * 当底层文件损坏或发生非 ENOENT 读取失败时，strict 模式抛错中止，严禁覆盖写盘。
 */
export async function acceptEditDeltaCandidateToUserMemory(
  projectPath: string,
  candidate: EditDeltaCandidate,
): Promise<AcceptEditDeltaResult> {
  const trimmedPath = projectPath.trim()
  if (!trimmedPath) {
    throw new Error("Project path is required to save edit-delta preference")
  }

  const lockKey = `user-memory:${normalizePath(trimmedPath)}`
  return withProjectLock(lockKey, async () => {
    const filePath = getDefaultUserMemoryPath(trimmedPath)
    const store = await loadUserMemory(filePath, { strict: true })

    const existing =
      store.preferences.find(
        (pref) => pref.key === candidate.preferenceKey && pref.category === candidate.category,
      ) ?? findPreferenceByKey(store, candidate.preferenceKey)
    if (existing && existing.category === candidate.category) {
      if (existing.value === candidate.preferenceValue) {
        return {
          preference: existing,
          filePath,
          alreadyExisted: true,
        }
      }
      const updated = updatePreference(store, existing.id, {
        value: candidate.preferenceValue,
        label: buildPreferenceLabel(candidate),
      })
      if (updated) {
        await saveUserMemory(filePath, store)
        invalidateUserMemoryCache()
        return {
          preference: updated,
          filePath,
          alreadyExisted: false,
        }
      }
    }

    const preference = addPreference(store, {
      key: candidate.preferenceKey,
      value: candidate.preferenceValue,
      category: candidate.category,
      label: buildPreferenceLabel(candidate),
    })

    await saveUserMemory(filePath, store)
    invalidateUserMemoryCache()

    return {
      preference,
      filePath,
      alreadyExisted: false,
    }
  })
}
