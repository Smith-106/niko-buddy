// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * character-state-slice.ts — 角色状态按章号时间切片与未来态清理纯函数模块。
 *
 * 解决百万字长篇中「角色状态被未来章覆盖后，回读早期章出现未来态污染或整个人被丢弃」问题：
 * - 每次写入按章号记录完整一致快照 `chapterSnapshots[String(chapter)]`；
 * - 按 `asOfChapter` 查询时严格返回 `<= asOfChapter` 的最大章号完整一致快照；
 * - 支持 `overwriteFuture` / `pruneFutureAfterChapter` 清理错误未来态并重算顶层 head。
 */

import type {
  CharacterCultivationProgress,
  CharacterState,
  CharacterStateStore,
} from "./character-state"

export interface CharacterStateChapterSnapshot {
  chapterNumber: number
  currentLocation: string
  status: string
  equipment: string[]
  abilities: string[]
  cultivation?: CharacterCultivationProgress
  isAlive?: boolean
  deathChapter?: number
  note?: string
  updatedAt?: string
}

export interface CharacterStateSnapshotOptions {
  overwriteFuture?: boolean
  pruneFutureAfterChapter?: number
  note?: string
  /** 单角色保留快照上限（默认 MAX_RETAINED_CHARACTER_CHAPTER_SNAPSHOTS = 12）。 */
  maxRetainedSnapshots?: number
  /** #174 双时间轴保护：为 true 时仅追加历史切片快照，阻断覆写主线 head/latest 状态。 */
  skipHeadUpdate?: boolean
}

export interface CharacterStateSliceResult {
  store: CharacterStateStore
  filteredFutureCount: number
  /** #201.12：命中已裁剪历史滑窗而无法安全还原的角色名列表（需要从磁盘快照重放）。 */
  truncatedCharacters?: string[]
}

export interface CharacterStateAsOfDetail {
  state: CharacterState | null
  /** 若为 true，说明目标章号落在首章与次新保留章之间的已裁剪区间，不可回退第 1 章状态冒充。 */
  truncated: boolean
  prunedRange?: { afterChapter: number; beforeChapter: number }
}

function cloneCultivation(
  cultivation?: CharacterCultivationProgress,
): CharacterCultivationProgress | undefined {
  if (!cultivation) return undefined
  return {
    ...cultivation,
    ...(cultivation.milestones ? { milestones: cultivation.milestones.map((m) => ({ ...m })) } : {}),
  }
}

function buildSnapshotFromCharacter(
  character: CharacterState,
  chapterNumber: number,
  note?: string,
): CharacterStateChapterSnapshot {
  return {
    chapterNumber,
    currentLocation: character.currentLocation,
    status: character.status,
    equipment: [...character.equipment],
    abilities: [...character.abilities],
    ...(character.cultivation ? { cultivation: cloneCultivation(character.cultivation) } : {}),
    ...(character.isAlive !== undefined ? { isAlive: character.isAlive } : {}),
    ...(character.deathChapter !== undefined ? { deathChapter: character.deathChapter } : {}),
    ...(note ? { note } : {}),
    ...(character.lastUpdatedAt ? { updatedAt: character.lastUpdatedAt } : {}),
  }
}

function applySnapshotOntoCharacter(
  base: CharacterState,
  snapshot: CharacterStateChapterSnapshot,
): CharacterState {
  const next: CharacterState = {
    ...base,
    currentLocation: snapshot.currentLocation,
    status: snapshot.status,
    equipment: [...snapshot.equipment],
    abilities: [...snapshot.abilities],
    lastUpdatedChapter: snapshot.chapterNumber,
    lastUpdatedAt: snapshot.updatedAt ?? base.lastUpdatedAt,
    ...(snapshot.cultivation ? { cultivation: cloneCultivation(snapshot.cultivation) } : {}),
    ...(snapshot.isAlive !== undefined ? { isAlive: snapshot.isAlive } : {}),
    ...(snapshot.deathChapter !== undefined ? { deathChapter: snapshot.deathChapter } : {}),
  }
  if (!snapshot.cultivation) delete next.cultivation
  if (snapshot.isAlive === undefined) delete next.isAlive
  if (snapshot.deathChapter === undefined) delete next.deathChapter
  return next
}

function sortedSnapshots(
  snapshots: Record<string, CharacterStateChapterSnapshot> | undefined,
): CharacterStateChapterSnapshot[] {
  if (!snapshots) return []
  return Object.values(snapshots)
    .filter((snap) => Number.isInteger(snap.chapterNumber) && snap.chapterNumber > 0)
    .sort((a, b) => a.chapterNumber - b.chapterNumber)
}

function buildCombinedCharacterHead(
  prevState: CharacterState | undefined,
  nextState: CharacterState,
  latest: CharacterStateChapterSnapshot | undefined,
  existingMap: Record<string, CharacterStateChapterSnapshot>,
  skipHeadUpdate?: boolean,
): CharacterState {
  if (skipHeadUpdate) {
    const preserved: CharacterState = { ...(prevState ?? nextState) }
    if (Object.keys(existingMap).length > 0) preserved.chapterSnapshots = existingMap
    else delete preserved.chapterSnapshots
    return preserved
  }
  const base: CharacterState = { ...nextState }
  if (!latest) {
    delete base.chapterSnapshots
    return base
  }
  return {
    ...applySnapshotOntoCharacter(base, latest),
    chapterSnapshots: existingMap,
  }
}

/**
 * 为角色状态写入按章完整一致快照，并按需裁剪未来章快照与重算 head 字段。
 */
export function recordCharacterStateChapterSnapshot(
  prevState: CharacterState | undefined,
  nextState: CharacterState,
  chapterNumber: number,
  options?: CharacterStateSnapshotOptions,
): { state: CharacterState; prunedSnapshots: number } {
  const safeChapter = Math.max(1, Math.floor(chapterNumber))
  const existingMap: Record<string, CharacterStateChapterSnapshot> = {
    ...(prevState?.chapterSnapshots ?? nextState.chapterSnapshots ?? {}),
  }

  // 若旧数据尚无快照且已有不同历史章号，先补录旧 head 快照防止历史回读丢失。
  if (
    prevState &&
    Object.keys(existingMap).length === 0 &&
    Number.isInteger(prevState.lastUpdatedChapter) &&
    prevState.lastUpdatedChapter > 0 &&
    prevState.lastUpdatedChapter !== safeChapter
  ) {
    existingMap[String(prevState.lastUpdatedChapter)] = buildSnapshotFromCharacter(
      prevState,
      prevState.lastUpdatedChapter,
    )
  }

  existingMap[String(safeChapter)] = buildSnapshotFromCharacter(
    nextState,
    safeChapter,
    options?.note,
  )

  const cutoff =
    options?.pruneFutureAfterChapter !== undefined
      ? Math.max(0, Math.floor(options.pruneFutureAfterChapter))
      : options?.overwriteFuture
        ? safeChapter
        : undefined

  let prunedSnapshots = 0
  if (cutoff !== undefined) {
    for (const key of Object.keys(existingMap)) {
      const snap = existingMap[key]
      if (!snap || snap.chapterNumber > cutoff) {
        delete existingMap[key]
        prunedSnapshots += 1
      }
    }
  }

  const ordered = sortedSnapshots(existingMap)
  const latest = ordered[ordered.length - 1]
  const combined = buildCombinedCharacterHead(
    prevState,
    nextState,
    latest,
    existingMap,
    options?.skipHeadUpdate,
  )
  if (!latest) {
    return { state: combined, prunedSnapshots }
  }
  const cap =
    options?.maxRetainedSnapshots !== undefined
      ? Math.max(1, Math.floor(options.maxRetainedSnapshots))
      : MAX_RETAINED_CHARACTER_CHAPTER_SNAPSHOTS
  return {
    state: compactCharacterChapterSnapshots(combined, cap),
    prunedSnapshots,
  }
}

/**
 * 仅对已有角色状态执行未来快照裁剪（不强行写入新章快照）。
 */
export function pruneCharacterStateFutureSnapshots(
  state: CharacterState,
  afterChapter: number,
): { state: CharacterState | null; prunedSnapshots: number } {
  const cutoff = Math.max(0, Math.floor(afterChapter))
  const existingMap: Record<string, CharacterStateChapterSnapshot> = {
    ...(state.chapterSnapshots ?? {}),
  }
  let prunedSnapshots = 0
  for (const key of Object.keys(existingMap)) {
    const snap = existingMap[key]
    if (!snap || snap.chapterNumber > cutoff) {
      delete existingMap[key]
      prunedSnapshots += 1
    }
  }
  const ordered = sortedSnapshots(existingMap)
  if (ordered.length > 0) {
    const latest = ordered[ordered.length - 1]!
    return {
      state: {
        ...applySnapshotOntoCharacter(state, latest),
        chapterSnapshots: existingMap,
      },
      prunedSnapshots,
    }
  }
  if (state.lastUpdatedChapter > cutoff) {
    return { state: null, prunedSnapshots: Math.max(prunedSnapshots, 1) }
  }
  return { state, prunedSnapshots }
}

function detectPrunedWindowGap(
  state: CharacterState,
  ordered: readonly CharacterStateChapterSnapshot[],
  cutoff: number,
): { afterChapter: number; beforeChapter: number } | null {
  if (ordered.length < 2) return null
  const firstChapter = ordered[0]!.chapterNumber
  const secondChapter = ordered[1]!.chapterNumber
  const isTruncatedWindow =
    state.snapshotWindowTruncated === true
    || (ordered.length >= MAX_RETAINED_CHARACTER_CHAPTER_SNAPSHOTS && secondChapter - firstChapter > 1)
  if (!isTruncatedWindow) return null
  if (cutoff > firstChapter && cutoff < secondChapter) {
    return { afterChapter: firstChapter, beforeChapter: secondChapter }
  }
  return null
}

/**
 * #201.12：带裁剪区间诊断的按章状态查询。
 * 若 `asOfChapter` 落在已裁剪滑窗 `(firstChapter, secondRetainedChapter)` 内，
 * 显式返回 `{ state: null, truncated: true, prunedRange }` 而非静默返回第 1 章初始态。
 */
export function resolveCharacterStateAsOfDetailed(
  state: CharacterState,
  asOfChapter: number,
): CharacterStateAsOfDetail {
  const cutoff = Math.max(0, Math.floor(asOfChapter))
  const ordered = sortedSnapshots(state.chapterSnapshots)
  if (ordered.length > 0) {
    const gap = detectPrunedWindowGap(state, ordered, cutoff)
    if (gap) {
      return { state: null, truncated: true, prunedRange: gap }
    }
    let matched: CharacterStateChapterSnapshot | null = null
    for (const snap of ordered) {
      if (snap.chapterNumber <= cutoff) matched = snap
      else break
    }
    return { state: matched ? applySnapshotOntoCharacter(state, matched) : null, truncated: false }
  }
  if (
    Number.isInteger(state.lastUpdatedChapter) &&
    state.lastUpdatedChapter > 0 &&
    state.lastUpdatedChapter <= cutoff
  ) {
    return { state, truncated: false }
  }
  return { state: null, truncated: false }
}

/**
 * 严格返回 `<= asOfChapter` 的最新完整一致角色状态快照；
 * 无历史切片或落在已裁剪滑窗区间时返回 null（绝不静默返回第 1 章冒充中段章状态）。
 */
export function resolveCharacterStateAsOf(
  state: CharacterState,
  asOfChapter: number,
): CharacterState | null {
  return resolveCharacterStateAsOfDetailed(state, asOfChapter).state
}

export const MAX_RETAINED_CHARACTER_CHAPTER_SNAPSHOTS = 12

function snapshotStateSignature(snap: CharacterStateChapterSnapshot): string {
  return JSON.stringify([
    snap.currentLocation,
    snap.status,
    snap.equipment,
    snap.abilities,
    snap.cultivation?.system ?? "",
    snap.cultivation?.realm ?? "",
    snap.cultivation?.stage ?? "",
    snap.isAlive ?? null,
    snap.deathChapter ?? null,
  ])
}

/**
 * Issue #85：对超长篇角色的 `chapterSnapshots` 执行无损去重 + 滑动窗口压缩。
 * 仅当切片数超过 `maxRetained`（默认 12）时触发：
 * 1) 折叠状态完全未变化的连续章节切片；
 * 2) 若仍超过上限，保留首章基线 + 最近 `maxRetained - 1` 章，控制单文件体积。
 */
export function compactCharacterChapterSnapshots(
  character: CharacterState,
  maxRetained = MAX_RETAINED_CHARACTER_CHAPTER_SNAPSHOTS,
): CharacterState {
  const snapshots = character.chapterSnapshots
  if (!snapshots) return character
  const safeMax = Math.max(1, Math.floor(maxRetained))
  const ordered = sortedSnapshots(snapshots)
  if (ordered.length <= safeMax) return character

  const deduped: CharacterStateChapterSnapshot[] = []
  let prevSig: string | null = null
  for (let i = 0; i < ordered.length; i += 1) {
    const snap = ordered[i]!
    const sig = snapshotStateSignature(snap)
    const isLast = i === ordered.length - 1
    if (deduped.length === 0 || sig !== prevSig || isLast) {
      deduped.push(snap)
      prevSig = sig
    }
  }

  const didPruneMiddle = deduped.length > safeMax
  const kept =
    !didPruneMiddle
      ? deduped
      : safeMax === 1
        ? [deduped[deduped.length - 1]!]
        : [deduped[0]!, ...deduped.slice(-(safeMax - 1))]
  const compacted: Record<string, CharacterStateChapterSnapshot> = {}
  for (const snap of kept) {
    compacted[String(snap.chapterNumber)] = snap
  }
  return {
    ...character,
    chapterSnapshots: compacted,
    ...(didPruneMiddle || character.snapshotWindowTruncated ? { snapshotWindowTruncated: true } : {}),
  }
}

/**
 * 对整份角色状态库执行按章时间切片（`asOfChapter` 未传时原样返回）。
 */
export function sliceCharacterStateStoreAsOf(
  store: CharacterStateStore,
  asOfChapter?: number,
): CharacterStateSliceResult {
  if (asOfChapter === undefined) {
    return { store, filteredFutureCount: 0 }
  }
  const characters: CharacterState[] = []
  const truncatedCharacters: string[] = []
  let filteredFutureCount = 0
  for (const character of store.characters) {
    const detail = resolveCharacterStateAsOfDetailed(character, asOfChapter)
    if (detail.state) {
      characters.push(detail.state)
    } else if (detail.truncated) {
      truncatedCharacters.push(character.characterName)
    } else {
      filteredFutureCount += 1
    }
  }
  return {
    store: { ...store, characters },
    filteredFutureCount,
    ...(truncatedCharacters.length > 0 ? { truncatedCharacters } : {}),
  }
}
