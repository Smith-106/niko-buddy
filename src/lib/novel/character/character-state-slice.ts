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
}

export interface CharacterStateSliceResult {
  store: CharacterStateStore
  filteredFutureCount: number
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
  const base: CharacterState = {
    ...nextState,
    ...(Object.keys(existingMap).length > 0 ? { chapterSnapshots: existingMap } : {}),
  }
  if (!latest) {
    delete base.chapterSnapshots
    return { state: base, prunedSnapshots }
  }
  const cap =
    options?.maxRetainedSnapshots !== undefined
      ? Math.max(1, Math.floor(options.maxRetainedSnapshots))
      : MAX_RETAINED_CHARACTER_CHAPTER_SNAPSHOTS
  const combined: CharacterState = {
    ...applySnapshotOntoCharacter(base, latest),
    chapterSnapshots: existingMap,
  }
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

/**
 * 严格返回 `<= asOfChapter` 的最新完整一致角色状态快照；无历史切片时返回 null。
 */
export function resolveCharacterStateAsOf(
  state: CharacterState,
  asOfChapter: number,
): CharacterState | null {
  const cutoff = Math.max(0, Math.floor(asOfChapter))
  const ordered = sortedSnapshots(state.chapterSnapshots)
  if (ordered.length > 0) {
    let matched: CharacterStateChapterSnapshot | null = null
    for (const snap of ordered) {
      if (snap.chapterNumber <= cutoff) matched = snap
      else break
    }
    return matched ? applySnapshotOntoCharacter(state, matched) : null
  }
  if (
    Number.isInteger(state.lastUpdatedChapter) &&
    state.lastUpdatedChapter > 0 &&
    state.lastUpdatedChapter <= cutoff
  ) {
    return state
  }
  return null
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

  const kept =
    deduped.length <= safeMax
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
  let filteredFutureCount = 0
  for (const character of store.characters) {
    const sliced = resolveCharacterStateAsOf(character, asOfChapter)
    if (sliced) characters.push(sliced)
    else filteredFutureCount += 1
  }
  return {
    store: { ...store, characters },
    filteredFutureCount,
  }
}
