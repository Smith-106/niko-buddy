// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * MCP 原子批处理原语（Issue #103，Wave 2C）：
 * - `runChapterCommitBundle` (`chapter.commit_bundle`)：单事务串联草稿采纳、快照提交与增量台账更新，支持 dryRun 与失败回滚；
 * - `runBatchPrepareVolumePack` (`batch.prepare_volume_pack`)：零写盘、零 LLM 单往返卷间规划与冷角回召聚合包；
 * - `runReviewCompareRevisions` (`review.compare_revisions`)：零写盘、零 LLM 双稿并排机械门控 + L9 结构/节奏对比裁决。
 */

import { deleteFile, readFile, writeFileAtomic } from "@/commands/fs"
import { loadSubplotBoard, saveSubplotBoard, summarizeFactsStore, type FactsStoreSummary, type Subplot, type SubplotBoardStore, type SubplotStatus } from "@/lib/novel/canon"
import { archiveStaleChapterDrafts, deleteChapterSnapshots, getDraftGateStatus, listChapterDrafts, listSnapshotHistory, loadSnapshot, readChapterDraftById, readDraftChapterNumber, resolveChapterDraftAdoptionTarget, restoreSnapshotHistory, type ArchiveStaleDraftsOptions, type ArchiveStaleDraftsReport, type ChapterSnapshot, type L9StructuralDiagnosis, type SnapshotHistoryEntry, type TrackL9Snapshot } from "@/lib/novel/chapter"
import { loadCharacterStates, loadEncounterMatrix, saveCharacterStates, saveEncounterMatrix, type CharacterState, type CharacterStateStore, type EncounterMatrixStore } from "@/lib/novel/character"
import { assertLeaseWritable, loadNovelSessionStatus, reconcileArchivedDraftsInStatus, saveNovelSessionStatus, withProjectLock, type ChapterDraft, type NovelSessionStatus } from "@/lib/novel/control-plane"
import { flattenOutlineChapters, loadOutlineModel, loadStoryCompass, saveStoryCompass, updateCompass, type CompassUpdate, type OutlineModel, type OutlineModelVolume, type StoryCompass } from "@/lib/novel/director"
import { loadForeshadowingTracker, loadResourceLedger, markAbandoned, saveForeshadowingTracker, saveResourceLedger, type Foreshadowing, type ForeshadowingStatus, type ForeshadowingStore, type ResourceLedgerStore } from "@/lib/novel/memory"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import type { SixReviewDimensionKey } from "@/lib/novel/review"
import { listScopeFiles } from "@/lib/novel/tools"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { runDraftAccept, runSnapshotCommit } from "./formal-commit-tools"
import { runReviewL9Diagnose } from "./l9-diagnose-tool"
import { runMechanicalGateForMcp, type MechanicalGateAnyReport, type MechanicalGateInput, type MechanicalGateIssue } from "./mechanical-gate"
import { listStagedSnapshots, removeStagedSnapshot, runSnapshotStageCandidate, type StagedSnapshotSummary } from "./snapshot-staging-tool"
import { DRAFT_ID_PATTERN, projectRoot } from "./state-bridge-types"

const READ_ONLY_BATCH_META = { readOnly: true as const, zeroLlm: true as const, diskWrites: 0 as const }
const SIX_DIM_KEYS: readonly SixReviewDimensionKey[] = ["consistency", "continuity", "character", "thrill", "pacing", "pull"]
const FORESHADOW_STATUS_SET = new Set<ForeshadowingStatus>(["planted", "advanced", "resolved", "abandoned"])
const SUBPLOT_STATUS_SET = new Set<SubplotStatus>(["proposed", "active", "paused", "resolved"])
const SNAPSHOT_SIGNAL_KEYS = [
  "summary", "characters", "events", "newCanonFacts", "foreshadowingChanges",
  "foreshadowings", "worldFacts", "particleUpdates", "knowledgeChanges",
] as const

const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const isPlainObject = (raw: unknown): raw is Record<string, unknown> => Boolean(raw) && typeof raw === "object" && !Array.isArray(raw)
const isCharacterAliveState = (c: CharacterState): boolean => c.isAlive === true || (c.isAlive !== false && c.deathChapter == null)

function omitUndefined<T extends object>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v
  return out as Partial<T>
}

function assertPositiveInt(raw: unknown, label: string, max = 100_000): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > max) {
    throw new Error(`${label} 必须是 1..=${max} 的正整数`)
  }
  return raw
}

// ── 1. chapter.commit_bundle ─────────────────────────────────────────────────

export type CharacterStateUpdateInput = Partial<Pick<
  CharacterState,
  "currentLocation" | "status" | "equipment" | "abilities" | "relationships" | "isAlive" | "deathChapter" | "lastSeenChapter" | "cultivation"
>> & { characterName: string }
export type ForeshadowingUpdateInput = Partial<Omit<Foreshadowing, "source">>
export type SubplotUpdateInput = Partial<Subplot> & { progressEntry?: string }

export interface ChapterCommitBundleDeps {
  listDrafts: (projectPath: string) => Promise<ChapterDraft[]>
  readDraft: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  resolveAdoptionTarget: typeof resolveChapterDraftAdoptionTarget
  listStagedSnapshots: (projectPath: string) => Promise<StagedSnapshotSummary[]>
  runDraftAccept: (projectPath: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
  runSnapshotStageCandidate: (projectPath: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
  runSnapshotCommit: (projectPath: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
  loadCharacterStates: (projectPath: string) => Promise<CharacterStateStore>
  saveCharacterStates: (projectPath: string, store: CharacterStateStore) => Promise<void>
  loadForeshadowingTracker: (projectPath: string) => Promise<ForeshadowingStore>
  saveForeshadowingTracker: (projectPath: string, store: ForeshadowingStore) => Promise<void>
  loadSubplotBoard: (projectPath: string) => Promise<SubplotBoardStore>
  saveSubplotBoard: (projectPath: string, store: SubplotBoardStore) => Promise<void>
  loadStoryCompass: (projectPath: string) => Promise<StoryCompass>
  saveStoryCompass: (projectPath: string, compass: StoryCompass) => Promise<void>
  loadStatus?: (projectPath: string) => Promise<NovelSessionStatus | null>
  saveStatus?: (projectPath: string, status: NovelSessionStatus) => Promise<void>
  loadEncounterMatrix?: (projectPath: string) => Promise<EncounterMatrixStore>
  saveEncounterMatrix?: (projectPath: string, store: EncounterMatrixStore) => Promise<void>
  loadResourceLedger?: (projectPath: string) => Promise<ResourceLedgerStore>
  saveResourceLedger?: (projectPath: string, store: ResourceLedgerStore) => Promise<void>
  loadSnapshot?: (projectPath: string, chapterNumber: number) => Promise<ChapterSnapshot | null>
  listSnapshotHistory?: (projectPath: string, chapterNumber: number) => Promise<SnapshotHistoryEntry[]>
  deleteChapterSnapshots?: (projectPath: string, chapterNumber: number) => Promise<void>
  restoreSnapshotHistory?: (projectPath: string, chapterNumber: number, historyFileName: string) => Promise<void>
  removeStagedSnapshot?: (projectPath: string, chapterNumber: number) => Promise<void>
  archiveStaleDrafts?: (projectPath: string, options?: ArchiveStaleDraftsOptions) => Promise<ArchiveStaleDraftsReport>
  reconcileArchivedDrafts?: (projectPath: string, archivedDraftIds: readonly string[]) => Promise<void>
  readFileText: (path: string) => Promise<string>
  writeFileText: (path: string, content: string) => Promise<void>
  deleteFile: (path: string) => Promise<void>
  assertLease?: typeof assertLeaseWritable
  withLock: <T>(projectPath: string, fn: () => Promise<T>) => Promise<T>
  now: () => string
}

export interface ChapterCommitBundleResult {
  ok: boolean; dryRun: boolean; chapterNumber: number; draftId: string; formalChapterPath: string
  stepsPlanned?: string[]; committedSteps: string[]; rolledBack: boolean; rollbackErrors?: string[]; error?: string
  acceptResult?: Record<string, unknown> | null; snapshotResult?: Record<string, unknown> | null
  archivedStale?: ArchiveStaleDraftsReport | null
  updatedLedgers: string[]; warnings: string[]
}

interface ParsedCommitBundleParams {
  chapterNumber: number; draftId?: string; expectedSha256?: string; force: boolean; dryRun: boolean
  archiveStaleDrafts: boolean; commitSnapshot: boolean; inlineSnapshot?: Record<string, unknown>
  characterStateUpdates: CharacterStateUpdateInput[]; foreshadowingUpdates: ForeshadowingUpdateInput[]
  subplotUpdates: SubplotUpdateInput[]; compassUpdate?: CompassUpdate
  leaseHolder?: string; leaseEtag?: string
}

interface CommitBundleBackups {
  draftFile: { path: string; existed: boolean; content: string | null }
  formalChapter: { path: string; existed: boolean; content: string | null }
  status: NovelSessionStatus | null
  stagedSnapshot: StagedSnapshotSummary | null
  hadCommittedSnapshot: boolean
  preCommitSnapshotHistoryNames: Set<string>
  encounterMatrix: EncounterMatrixStore | null
  resourceLedger: ResourceLedgerStore | null
  characterStates: CharacterStateStore | null; foreshadowing: ForeshadowingStore | null
  subplots: SubplotBoardStore | null; compass: StoryCompass | null
}

interface CommitBundleTouched {
  draft: boolean; status: boolean; formal: boolean; stagedSnapshot: boolean; inlineStaged: boolean
  snapshot: boolean; char: boolean; fs: boolean; sub: boolean; compass: boolean
}

function defaultCommitBundleDeps(): ChapterCommitBundleDeps {
  return {
    listDrafts: listChapterDrafts, readDraft: readChapterDraftById, resolveAdoptionTarget: resolveChapterDraftAdoptionTarget,
    listStagedSnapshots: (pp) => listStagedSnapshots(pp), runDraftAccept: (pp, p) => runDraftAccept(pp, p),
    runSnapshotStageCandidate: (pp, p) => runSnapshotStageCandidate(pp, p), runSnapshotCommit: (pp, p) => runSnapshotCommit(pp, p),
    loadCharacterStates, saveCharacterStates, loadForeshadowingTracker, saveForeshadowingTracker,
    loadSubplotBoard, saveSubplotBoard, loadStoryCompass, saveStoryCompass,
    loadStatus: loadNovelSessionStatus, saveStatus: saveNovelSessionStatus,
    loadEncounterMatrix, saveEncounterMatrix, loadResourceLedger, saveResourceLedger,
    loadSnapshot, listSnapshotHistory,
    deleteChapterSnapshots: (pp, ch) => deleteChapterSnapshots(pp, ch),
    restoreSnapshotHistory: async (pp, ch, fileName) => { await restoreSnapshotHistory(pp, ch, fileName) },
    removeStagedSnapshot: (pp, ch) => removeStagedSnapshot(pp, ch),
    archiveStaleDrafts: (pp, opts) => archiveStaleChapterDrafts(pp, opts),
    reconcileArchivedDrafts: async (pp, archivedDraftIds) => {
      await reconcileArchivedDraftsInStatus({ projectPath: pp, archivedDraftIds: [...archivedDraftIds] })
    },
    readFileText: readFile, writeFileText: writeFileAtomic, deleteFile,
    withLock: (pp, fn) => withProjectLock(pp, fn), now: () => new Date().toISOString(),
  }
}

function validateInlineSnapshot(raw: unknown): Record<string, unknown> {
  if (!isPlainObject(raw)) throw new Error("INVALID_SNAPSHOT: snapshot 必须是 JSON 对象")
  const ok = SNAPSHOT_SIGNAL_KEYS.some((k) => {
    const v = raw[k]
    return typeof v === "string" ? v.trim().length > 0 : Array.isArray(v) && v.length > 0
  })
  if (!ok) throw new Error("INVALID_SNAPSHOT: snapshot 缺少有效记忆信号字段")
  return raw
}

function parseOptionalObjectArray<T>(raw: unknown, field: string): T[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error(`chapter.commit_bundle: ${field} 必须是数组`)
  for (let i = 0; i < raw.length; i += 1) {
    if (!isPlainObject(raw[i])) throw new Error(`chapter.commit_bundle: ${field}[${i}] 必须是对象`)
  }
  return raw as T[]
}

function parseCommitBundleParams(params: Record<string, unknown>): ParsedCommitBundleParams {
  const chapterNumber = assertPositiveInt(params.chapterNumber, "chapter.commit_bundle: chapterNumber")
  const draftId = typeof params.draftId === "string" && params.draftId.trim() ? params.draftId.trim() : undefined
  const expectedSha256 = typeof params.expectedSha256 === "string" && params.expectedSha256.trim() ? params.expectedSha256.trim() : undefined
  const inlineSnapshot = params.snapshot !== undefined ? validateInlineSnapshot(params.snapshot) : undefined
  const characterStateUpdates = parseOptionalObjectArray<CharacterStateUpdateInput>(params.characterStateUpdates, "characterStateUpdates")
  if (characterStateUpdates.some((i) => typeof i.characterName !== "string" || !i.characterName.trim())) {
    throw new Error("chapter.commit_bundle: characterStateUpdates 每项必须包含非空 characterName")
  }
  const foreshadowingUpdates = parseOptionalObjectArray<ForeshadowingUpdateInput>(params.foreshadowingUpdates, "foreshadowingUpdates")
  const subplotUpdates = parseOptionalObjectArray<SubplotUpdateInput>(params.subplotUpdates, "subplotUpdates")
  if (params.compassUpdate !== undefined && !isPlainObject(params.compassUpdate)) {
    throw new Error("chapter.commit_bundle: compassUpdate 必须是对象")
  }
  const leaseHolder = typeof params.leaseHolder === "string" && params.leaseHolder.trim() ? params.leaseHolder.trim() : undefined
  const leaseEtag = typeof params.leaseEtag === "string" && params.leaseEtag.trim() ? params.leaseEtag.trim() : undefined
  return {
    chapterNumber, ...omitUndefined({ draftId, expectedSha256, inlineSnapshot, leaseHolder, leaseEtag }),
    force: params.force === true, dryRun: params.dryRun === true, archiveStaleDrafts: params.archiveStaleDrafts === true,
    commitSnapshot: params.commitSnapshot !== false, characterStateUpdates, foreshadowingUpdates, subplotUpdates,
    ...(params.compassUpdate ? { compassUpdate: params.compassUpdate as CompassUpdate } : {}),
  }
}

function resolveDraftGate(draft: ChapterDraft): string {
  if (draft.partial === true || draft.adoptionGate?.status === "partial") return "partial"
  if (draft.adoptionGate == null) return draft.sourceConversationId === "manual" ? "passed" : "unassessed"
  return getDraftGateStatus(draft)
}

async function resolveBundleDraft(projectPath: string, chapterNumber: number, draftId: string | undefined, deps: ChapterCommitBundleDeps): Promise<ChapterDraft> {
  if (draftId) {
    if (!DRAFT_ID_PATTERN.test(draftId)) throw new Error(`INVALID_DRAFT_ID: 非法 draftId：${draftId}`)
    const found = await deps.readDraft(projectPath, draftId)
    if (!found) throw new Error(`DRAFT_NOT_FOUND: 未找到草稿 ${draftId}`)
    const parsedNum = readDraftChapterNumber(found.chapterName)
    if (parsedNum !== undefined && parsedNum !== chapterNumber) {
      throw new Error(`CHAPTER_MISMATCH: 草稿 ${draftId} 属于第 ${parsedNum} 章，与 chapterNumber=${chapterNumber} 不一致`)
    }
    return found
  }
  const candidates = (await deps.listDrafts(projectPath))
    .filter((d) => d.status === "draft" && readDraftChapterNumber(d.chapterName) === chapterNumber)
    .sort((a, b) => Number(resolveDraftGate(b) === "passed") - Number(resolveDraftGate(a) === "passed") || b.createdAt - a.createdAt)
  if (candidates.length === 0) throw new Error(`DRAFT_NOT_FOUND: 未找到第 ${chapterNumber} 章的待采纳草稿`)
  return candidates[0]!
}

function buildPlannedSteps(parsed: ParsedCommitBundleParams, hasStaged: boolean): string[] {
  const steps = ["draft.accept"]
  if (parsed.commitSnapshot && parsed.inlineSnapshot) steps.push("snapshot.stage_candidate", "snapshot.commit")
  else if (parsed.commitSnapshot && hasStaged) steps.push("snapshot.commit")
  if (parsed.characterStateUpdates.length > 0) steps.push("ledger.character_states")
  if (parsed.foreshadowingUpdates.length > 0) steps.push("ledger.foreshadowing")
  if (parsed.subplotUpdates.length > 0) steps.push("ledger.subplots")
  if (parsed.compassUpdate) steps.push("ledger.story_compass")
  if (parsed.archiveStaleDrafts) steps.push("draft.archive_stale")
  return steps
}

function validateCharacterStatePatches(updates: readonly CharacterStateUpdateInput[]): void {
  for (let i = 0; i < updates.length; i += 1) {
    const u = updates[i]!
    if (typeof u.characterName !== "string" || !u.characterName.trim()) {
      throw new Error(`chapter.commit_bundle: characterStateUpdates[${i}] 必须包含非空 characterName`)
    }
    if (u.equipment !== undefined && (!Array.isArray(u.equipment) || u.equipment.some((e) => typeof e !== "string"))) {
      throw new Error(`chapter.commit_bundle: characterStateUpdates[${i}].equipment 必须是字符串数组`)
    }
    if (u.abilities !== undefined && (!Array.isArray(u.abilities) || u.abilities.some((a) => typeof a !== "string"))) {
      throw new Error(`chapter.commit_bundle: characterStateUpdates[${i}].abilities 必须是字符串数组`)
    }
    if (u.relationships !== undefined && !isPlainObject(u.relationships)) {
      throw new Error(`chapter.commit_bundle: characterStateUpdates[${i}].relationships 必须是对象`)
    }
  }
}

function validateForeshadowingPatches(
  updates: readonly ForeshadowingUpdateInput[],
  existingStore?: ForeshadowingStore | null,
): void {
  const knownIds = new Set((existingStore?.items ?? []).map((e) => e.id))
  const knownNames = new Set((existingStore?.items ?? []).map((e) => e.name.trim()))
  const checkStore = existingStore !== undefined && existingStore !== null
  for (let i = 0; i < updates.length; i += 1) {
    const patch = updates[i]!
    if (patch.status !== undefined && (typeof patch.status !== "string" || !FORESHADOW_STATUS_SET.has(patch.status))) {
      throw new Error(`chapter.commit_bundle: foreshadowingUpdates[${i}].status 非法：${String(patch.status)}`)
    }
    const id = typeof patch.id === "string" ? patch.id.trim() : ""
    const name = typeof patch.name === "string" ? patch.name.trim() : ""
    const matched = checkStore ? (id ? knownIds.has(id) : name ? knownNames.has(name) : false) : Boolean(id)
    if (!matched && !name) {
      throw new Error(`chapter.commit_bundle: 新建伏笔更新项[${i}] 缺少 name`)
    }
    if (id) knownIds.add(id)
    if (name) knownNames.add(name)
  }
}

function validateSubplotPatches(
  updates: readonly SubplotUpdateInput[],
  existingStore?: SubplotBoardStore | null,
): void {
  const knownIds = new Set((existingStore?.items ?? []).map((e) => e.id))
  const knownTitles = new Set((existingStore?.items ?? []).map((e) => e.title.trim()))
  const checkStore = existingStore !== undefined && existingStore !== null
  for (let i = 0; i < updates.length; i += 1) {
    const patch = updates[i]!
    if (patch.status !== undefined && (typeof patch.status !== "string" || !SUBPLOT_STATUS_SET.has(patch.status))) {
      throw new Error(`chapter.commit_bundle: subplotUpdates[${i}].status 非法：${String(patch.status)}`)
    }
    const id = typeof patch.id === "string" ? patch.id.trim() : ""
    const title = typeof patch.title === "string" ? patch.title.trim() : ""
    const matched = checkStore ? (id ? knownIds.has(id) : title ? knownTitles.has(title) : false) : Boolean(id)
    if (!matched && !title) {
      throw new Error(`chapter.commit_bundle: 新建支线更新项[${i}] 缺少 title`)
    }
    if (id) knownIds.add(id)
    if (title) knownTitles.add(title)
  }
}

function validateCompassUpdatePatch(update: CompassUpdate): void {
  if (update.endingDirection !== undefined && typeof update.endingDirection !== "string") {
    throw new Error("chapter.commit_bundle: compassUpdate.endingDirection 必须是字符串")
  }
  if (update.estimatedScale !== undefined && typeof update.estimatedScale !== "string") {
    throw new Error("chapter.commit_bundle: compassUpdate.estimatedScale 必须是字符串")
  }
  if (update.resolvedThreads !== undefined && (!Array.isArray(update.resolvedThreads) || update.resolvedThreads.some((t) => typeof t !== "string"))) {
    throw new Error("chapter.commit_bundle: compassUpdate.resolvedThreads 必须是字符串数组")
  }
  if (update.newThreads !== undefined && (!Array.isArray(update.newThreads) || update.newThreads.some((t) => typeof t !== "string"))) {
    throw new Error("chapter.commit_bundle: compassUpdate.newThreads 必须是字符串数组")
  }
  if (update.declareFinalVolume !== undefined) {
    assertPositiveInt(update.declareFinalVolume, "chapter.commit_bundle: compassUpdate.declareFinalVolume")
  }
}

/** 写盘前干校验所有台账补丁，避免 `draft.accept` 落盘后才因非法补丁触发回滚。 */
function validateCommitBundleLedgers(
  parsed: ParsedCommitBundleParams,
  existing?: { foreshadowing?: ForeshadowingStore | null; subplots?: SubplotBoardStore | null },
): void {
  validateCharacterStatePatches(parsed.characterStateUpdates)
  validateForeshadowingPatches(parsed.foreshadowingUpdates, existing?.foreshadowing)
  validateSubplotPatches(parsed.subplotUpdates, existing?.subplots)
  if (parsed.compassUpdate) validateCompassUpdatePatch(parsed.compassUpdate)
}

function upsertItems<T, U>(items: readonly T[], updates: readonly U[], findIdx: (list: T[], u: U) => number, merge: (existing: T | undefined, u: U, idx: number) => T): T[] {
  const next = cloneJson([...items])
  for (const patch of updates) {
    const idx = findIdx(next, patch)
    const merged = merge(idx >= 0 ? next[idx] : undefined, patch, next.length)
    if (idx >= 0) next[idx] = merged
    else next.push(merged)
  }
  return next
}

function mergeCharacterStatePatch(prev: CharacterState | undefined, patch: CharacterStateUpdateInput, ch: number, now: string): CharacterState {
  const base: CharacterState = prev ?? {
    characterName: patch.characterName.trim(), currentLocation: "", status: "",
    equipment: [], abilities: [], relationships: {}, lastUpdatedChapter: ch, lastUpdatedAt: now, source: "mcp",
  }
  return {
    ...base, ...omitUndefined(patch), characterName: base.characterName,
    relationships: patch.relationships ? { ...base.relationships, ...patch.relationships } : base.relationships,
    equipment: patch.equipment ? [...patch.equipment] : base.equipment, abilities: patch.abilities ? [...patch.abilities] : base.abilities,
    lastSeenChapter: patch.lastSeenChapter ?? ch, lastUpdatedChapter: ch, lastUpdatedAt: now, source: prev?.source === "manual" ? "manual" : "mcp",
  }
}

function createForeshadowingItem(patch: ForeshadowingUpdateInput, status: ForeshadowingStatus | undefined, idx: number, ch: number): Foreshadowing {
  const name = patch.name?.trim()
  if (!name) throw new Error(`chapter.commit_bundle: 新建伏笔更新项[${idx}] 缺少 name`)
  return {
    id: patch.id?.trim() || `fs_ch${ch}_${idx + 1}`, name, description: patch.description ?? "", status: status ?? "planted",
    plantedChapter: patch.plantedChapter ?? ch, advancedChapters: patch.advancedChapters ? [...patch.advancedChapters] : [],
    relatedCharacters: patch.relatedCharacters ? [...patch.relatedCharacters] : [],
    relatedEvents: patch.relatedEvents ? [...patch.relatedEvents] : [], notes: patch.notes ?? "", source: "mcp",
    ...omitUndefined({ resolvedChapter: patch.resolvedChapter }),
  }
}

function mergeForeshadowingItem(existing: Foreshadowing | undefined, patch: ForeshadowingUpdateInput, idx: number, ch: number): Foreshadowing {
  const status = patch.status && FORESHADOW_STATUS_SET.has(patch.status) ? patch.status : undefined
  if (!existing) return createForeshadowingItem(patch, status, idx, ch)
  const base = status === "abandoned" && existing.status !== "abandoned" ? markAbandoned(existing) : existing
  return { ...base, ...omitUndefined({ ...patch, status }), id: base.id, source: base.source === "manual" ? "manual" : "mcp" }
}

function createSubplotItem(patch: SubplotUpdateInput, status: SubplotStatus | undefined, idx: number, ch: number): Subplot {
  const title = patch.title?.trim()
  if (!title) throw new Error(`chapter.commit_bundle: 新建支线更新项[${idx}] 缺少 title`)
  const progress = patch.progress ? [...patch.progress] : patch.progressEntry ? [patch.progressEntry] : []
  return {
    id: patch.id?.trim() || `sp_ch${ch}_${idx + 1}`, title, status: status ?? "active",
    startChapter: patch.startChapter ?? ch, lastSeenChapter: patch.lastSeenChapter ?? ch,
    relatedCharacters: patch.relatedCharacters ? [...patch.relatedCharacters] : [], summary: patch.summary ?? "", progress, notes: patch.notes ?? "",
    ...omitUndefined({ resolvedChapter: patch.resolvedChapter, targetResolutionChapter: patch.targetResolutionChapter, abandoned: patch.abandoned }),
  }
}

function mergeSubplotItem(existing: Subplot | undefined, patch: SubplotUpdateInput, idx: number, ch: number): Subplot {
  const status = patch.status && SUBPLOT_STATUS_SET.has(patch.status) ? patch.status : undefined
  if (!existing) return createSubplotItem(patch, status, idx, ch)
  const progress = patch.progress ? [...patch.progress] : [...existing.progress]
  if (patch.progressEntry && progress[progress.length - 1] !== patch.progressEntry) progress.push(patch.progressEntry)
  const { progressEntry: _ignored, ...rest } = patch
  return { ...existing, ...omitUndefined({ ...rest, status }), id: existing.id, lastSeenChapter: patch.lastSeenChapter ?? ch, progress }
}

async function captureOptionalBackup<T>(label: string, loader: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await loader()
  } catch (err) {
    logger.info("mcp:batch-primitives", `${label} unavailable before commit bundle`, { reason: toErrorMessage(err) })
    return fallback
  }
}

async function captureCommitBundleBackups(
  projectPath: string,
  chapterNumber: number,
  draftId: string,
  formalChapterPath: string,
  stagedSnapshot: StagedSnapshotSummary | null,
  flags: { needSnap: boolean; needChar: boolean; needFs: boolean; needSub: boolean; needCompass: boolean },
  deps: ChapterCommitBundleDeps,
): Promise<CommitBundleBackups> {
  const draftPath = `${projectRoot(projectPath)}/.qm-drafts/${draftId}.md`
  const [
    draftFile, formalChapter, status, hadCommittedSnapshot, preCommitSnapshotHistoryNames,
    encounterMatrix, resourceLedger, characterStates, foreshadowing, subplots, compass,
  ] = await Promise.all([
    captureOptionalBackup(
      "draft file",
      async () => ({ path: draftPath, existed: true, content: await deps.readFileText(draftPath) }),
      { path: draftPath, existed: false, content: null as string | null },
    ),
    captureOptionalBackup(
      "formal chapter",
      async () => ({ path: formalChapterPath, existed: true, content: await deps.readFileText(formalChapterPath) }),
      { path: formalChapterPath, existed: false, content: null as string | null },
    ),
    deps.loadStatus
      ? captureOptionalBackup("status.json", async () => { const s = await deps.loadStatus!(projectPath); return s ? cloneJson(s) : null }, null)
      : Promise.resolve(null),
    flags.needSnap && deps.loadSnapshot
      ? captureOptionalBackup("chapter snapshot", async () => (await deps.loadSnapshot!(projectPath, chapterNumber)) !== null, false)
      : Promise.resolve(false),
    flags.needSnap && deps.listSnapshotHistory
      ? captureOptionalBackup("snapshot history", async () => new Set((await deps.listSnapshotHistory!(projectPath, chapterNumber)).map((h) => h.fileName)), new Set<string>())
      : Promise.resolve(new Set<string>()),
    flags.needSnap && deps.loadEncounterMatrix
      ? captureOptionalBackup("encounter-matrix", async () => cloneJson(await deps.loadEncounterMatrix!(projectPath)), null)
      : Promise.resolve(null),
    flags.needSnap && deps.loadResourceLedger
      ? captureOptionalBackup("resource-ledger", async () => cloneJson(await deps.loadResourceLedger!(projectPath)), null)
      : Promise.resolve(null),
    flags.needChar ? deps.loadCharacterStates(projectPath).then(cloneJson) : Promise.resolve(null),
    flags.needFs ? deps.loadForeshadowingTracker(projectPath).then(cloneJson) : Promise.resolve(null),
    flags.needSub ? deps.loadSubplotBoard(projectPath).then(cloneJson) : Promise.resolve(null),
    flags.needCompass ? deps.loadStoryCompass(projectPath).then(cloneJson) : Promise.resolve(null),
  ])
  return {
    draftFile, formalChapter, status, stagedSnapshot, hadCommittedSnapshot, preCommitSnapshotHistoryNames,
    encounterMatrix, resourceLedger, characterStates, foreshadowing, subplots, compass,
  }
}

type RollbackStepRunner = (label: string, fn: () => Promise<void>) => Promise<void>

async function rollbackSnapshotAndFacts(
  projectPath: string, chapterNumber: number, backups: CommitBundleBackups,
  deps: ChapterCommitBundleDeps, runStep: RollbackStepRunner,
): Promise<void> {
  if (!backups.hadCommittedSnapshot) {
    if (deps.deleteChapterSnapshots) {
      await runStep("snapshot-and-facts", () => deps.deleteChapterSnapshots!(projectPath, chapterNumber))
    }
    return
  }
  if (deps.listSnapshotHistory && deps.restoreSnapshotHistory) {
    await runStep("snapshot-history-restore", async () => {
      const historyAfter = await deps.listSnapshotHistory!(projectPath, chapterNumber)
      const newlyArchived = historyAfter.find((h) => !backups.preCommitSnapshotHistoryNames.has(h.fileName))
      if (newlyArchived) {
        await deps.restoreSnapshotHistory!(projectPath, chapterNumber, newlyArchived.fileName)
      }
    })
  }
}

async function rollbackStagedSnapshot(
  projectPath: string, chapterNumber: number, backups: CommitBundleBackups,
  touched: CommitBundleTouched, deps: ChapterCommitBundleDeps, runStep: RollbackStepRunner,
): Promise<void> {
  if (backups.stagedSnapshot) {
    await runStep("staged-snapshot-restore", async () => {
      const snapshot = JSON.parse(backups.stagedSnapshot!.rawSnapshotJson) as Record<string, unknown>
      await deps.runSnapshotStageCandidate(projectPath, {
        chapterNumber,
        ...omitUndefined({ sourceDraftId: backups.stagedSnapshot!.sourceDraftId }),
        snapshot,
      })
    })
    return
  }
  if (touched.inlineStaged && deps.removeStagedSnapshot) {
    await runStep("staged-snapshot-remove", () => deps.removeStagedSnapshot!(projectPath, chapterNumber))
  }
}

async function rollbackDraftAndFormal(
  projectPath: string, backups: CommitBundleBackups, touched: CommitBundleTouched,
  deps: ChapterCommitBundleDeps, runStep: RollbackStepRunner,
): Promise<void> {
  if (touched.status && backups.status && deps.saveStatus) {
    await runStep("session-status", () => deps.saveStatus!(projectPath, backups.status!))
  }
  if (touched.draft && backups.draftFile.existed && backups.draftFile.content !== null) {
    await runStep("draft-file-restore", () => deps.writeFileText(backups.draftFile.path, backups.draftFile.content!))
  }
  if (!touched.formal) {
    if (!touched.draft) return
    let currentFormal: string
    try {
      currentFormal = await deps.readFileText(backups.formalChapter.path)
    } catch (err) {
      if (!isFileNotFoundError(err)) {
        logger.warn("mcp:batch-primitives", "formal chapter probe failed during rollback", {
          path: backups.formalChapter.path,
          error: toErrorMessage(err),
        })
      }
      return
    }
    if (backups.formalChapter.existed && currentFormal === backups.formalChapter.content) return
  }
  if (backups.formalChapter.existed && backups.formalChapter.content !== null) {
    await runStep("formal-chapter-restore", () => deps.writeFileText(backups.formalChapter.path, backups.formalChapter.content!))
    return
  }
  await runStep("formal-chapter-remove", async () => {
    try {
      await deps.deleteFile(backups.formalChapter.path)
    } catch (err) {
      if (isFileNotFoundError(err)) {
        logger.info("mcp:batch-primitives", "formal chapter already absent during rollback", {
          path: backups.formalChapter.path, reason: toErrorMessage(err),
        })
        return
      }
      throw err
    }
  })
}

async function rollbackCommitBundle(
  projectPath: string, chapterNumber: number, backups: CommitBundleBackups,
  touched: CommitBundleTouched, deps: ChapterCommitBundleDeps,
): Promise<string[]> {
  const errors: string[] = []
  const runStep: RollbackStepRunner = async (label, fn) => {
    try { await fn() } catch (err) {
      const msg = `${label}: ${toErrorMessage(err)}`
      logger.error("mcp:batch-primitives", "commit bundle rollback step failed", { label, error: msg })
      errors.push(msg)
    }
  }
  if (touched.snapshot) await rollbackSnapshotAndFacts(projectPath, chapterNumber, backups, deps, runStep)
  if (touched.compass && backups.compass) await runStep("story-compass", () => deps.saveStoryCompass(projectPath, backups.compass!))
  if (touched.sub && backups.subplots) await runStep("subplot-board", () => deps.saveSubplotBoard(projectPath, backups.subplots!))
  if (touched.fs && backups.foreshadowing) await runStep("foreshadowing-tracker", () => deps.saveForeshadowingTracker(projectPath, backups.foreshadowing!))
  if (touched.char && backups.characterStates) await runStep("character-states", () => deps.saveCharacterStates(projectPath, backups.characterStates!))
  if (touched.snapshot && backups.encounterMatrix && deps.saveEncounterMatrix) {
    await runStep("encounter-matrix", () => deps.saveEncounterMatrix!(projectPath, backups.encounterMatrix!))
  }
  if (touched.snapshot && backups.resourceLedger && deps.saveResourceLedger) {
    await runStep("resource-ledger", () => deps.saveResourceLedger!(projectPath, backups.resourceLedger!))
  }
  if (touched.stagedSnapshot) await rollbackStagedSnapshot(projectPath, chapterNumber, backups, touched, deps, runStep)
  await rollbackDraftAndFormal(projectPath, backups, touched, deps, runStep)
  return errors
}

async function runDeferredStaleDraftArchival(
  projectPath: string, chapterNumber: number, committedSteps: string[],
  warnings: string[], deps: ChapterCommitBundleDeps,
): Promise<ArchiveStaleDraftsReport | null> {
  if (!deps.archiveStaleDrafts) return null
  try {
    const archived = await deps.archiveStaleDrafts(projectPath, {
      keepLatestPerChapter: 1,
      formalChapterNumbers: new Set([chapterNumber]),
      archiveUnreviewedForFormalChapters: true,
      actor: "mcp:chapter.commit_bundle",
    })
    committedSteps.push("draft.archive_stale")
    if (archived.archivedIds.length > 0 && deps.reconcileArchivedDrafts) {
      await deps.reconcileArchivedDrafts(projectPath, archived.archivedIds).catch((err) => {
        logger.warn("mcp:batch-primitives", "reconcileArchivedDraftsInStatus skipped after commit_bundle", {
          chapterNumber, error: toErrorMessage(err),
        })
        warnings.push(`旧草稿归档状态对账跳过：${toErrorMessage(err)}`)
      })
    }
    return archived
  } catch (err) {
    logger.warn("mcp:batch-primitives", "deferred archiveStaleDrafts failed (non-fatal)", {
      chapterNumber, error: toErrorMessage(err),
    })
    warnings.push(`旧草稿归档失败（正式提交已成功）：${toErrorMessage(err)}`)
    return null
  }
}

async function applyCommitBundleLedgers(
  projectPath: string, parsed: ParsedCommitBundleParams,
  touched: { char: boolean; fs: boolean; sub: boolean; compass: boolean },
  committedSteps: string[], updatedLedgers: string[], deps: ChapterCommitBundleDeps,
): Promise<void> {
  const now = deps.now()
  const ch = parsed.chapterNumber
  if (parsed.characterStateUpdates.length > 0) {
    const store = await deps.loadCharacterStates(projectPath); touched.char = true
    const characters = upsertItems(
      store.characters ?? [], parsed.characterStateUpdates,
      (list, u) => list.findIndex((c) => c.characterName.trim().toLowerCase() === u.characterName.trim().toLowerCase()),
      (prev, u) => mergeCharacterStatePatch(prev, u, ch, now),
    )
    await deps.saveCharacterStates(projectPath, { characters, lastUpdated: now })
    committedSteps.push("ledger.character_states"); updatedLedgers.push("character-states")
  }
  if (parsed.foreshadowingUpdates.length > 0) {
    const store = await deps.loadForeshadowingTracker(projectPath); touched.fs = true
    const items = upsertItems(
      store.items ?? [], parsed.foreshadowingUpdates,
      (list, u) => u.id ? list.findIndex((e) => e.id === u.id) : u.name ? list.findIndex((e) => e.name.trim() === u.name!.trim()) : -1,
      (prev, u, idx) => mergeForeshadowingItem(prev, u, idx, ch),
    )
    await deps.saveForeshadowingTracker(projectPath, { items, lastUpdated: now })
    committedSteps.push("ledger.foreshadowing"); updatedLedgers.push("foreshadowing-tracker")
  }
  if (parsed.subplotUpdates.length > 0) {
    const store = await deps.loadSubplotBoard(projectPath); touched.sub = true
    const items = upsertItems(
      store.items ?? [], parsed.subplotUpdates,
      (list, u) => u.id ? list.findIndex((e) => e.id === u.id) : u.title ? list.findIndex((e) => e.title.trim() === u.title!.trim()) : -1,
      (prev, u, idx) => mergeSubplotItem(prev, u, idx, ch),
    )
    await deps.saveSubplotBoard(projectPath, { items, lastUpdated: now })
    committedSteps.push("ledger.subplots"); updatedLedgers.push("subplot-board")
  }
  if (parsed.compassUpdate) {
    const before = await deps.loadStoryCompass(projectPath); touched.compass = true
    await deps.saveStoryCompass(projectPath, updateCompass(before, parsed.compassUpdate, { now }))
    committedSteps.push("ledger.story_compass"); updatedLedgers.push("story-compass")
  }
}

async function executeCommitBundleLocked(
  projectPath: string, parsed: ParsedCommitBundleParams, draft: ChapterDraft,
  formalChapterPath: string, preExistingStaged: StagedSnapshotSummary | null,
  willCommitSnap: boolean, warnings: string[], deps: ChapterCommitBundleDeps,
): Promise<ChapterCommitBundleResult> {
  const backups = await captureCommitBundleBackups(
    projectPath, parsed.chapterNumber, draft.id, formalChapterPath, preExistingStaged,
    {
      needSnap: willCommitSnap,
      needChar: willCommitSnap || parsed.characterStateUpdates.length > 0,
      needFs: willCommitSnap || parsed.foreshadowingUpdates.length > 0,
      needSub: willCommitSnap || parsed.subplotUpdates.length > 0,
      needCompass: Boolean(parsed.compassUpdate),
    },
    deps,
  )
  // 写盘前针对已加载台账执行全量干校验，非法补丁立即抛错且零落盘。
  validateCommitBundleLedgers(parsed, { foreshadowing: backups.foreshadowing, subplots: backups.subplots })

  const committedSteps: string[] = []; const updatedLedgers: string[] = []
  const touched: CommitBundleTouched = {
    draft: false, status: false, formal: false, stagedSnapshot: false, inlineStaged: false,
    snapshot: false, char: false, fs: false, sub: false, compass: false,
  }
  let acceptResult: Record<string, unknown> | null = null; let snapshotResult: Record<string, unknown> | null = null
  try {
    touched.draft = true; touched.status = true
    acceptResult = await deps.runDraftAccept(projectPath, {
      draftId: draft.id, force: parsed.force, archiveStaleDrafts: false,
      commitStagedSnapshot: false,
      ...omitUndefined({ expectedSha256: parsed.expectedSha256, leaseHolder: parsed.leaseHolder, leaseEtag: parsed.leaseEtag }),
    })
    touched.formal = true
    committedSteps.push("draft.accept")
    if (willCommitSnap) {
      const normalized = parsed.inlineSnapshot ? { ...parsed.inlineSnapshot, chapterNumber: parsed.chapterNumber } : undefined
      if (normalized) {
        touched.stagedSnapshot = true
        if (!backups.stagedSnapshot) touched.inlineStaged = true
        await deps.runSnapshotStageCandidate(projectPath, { chapterNumber: parsed.chapterNumber, sourceDraftId: draft.id, snapshot: normalized })
        committedSteps.push("snapshot.stage_candidate")
      }
      touched.stagedSnapshot = true; touched.snapshot = true; touched.char = true; touched.fs = true; touched.sub = true
      snapshotResult = await deps.runSnapshotCommit(projectPath, {
        chapterNumber: parsed.chapterNumber,
        ...omitUndefined({ snapshot: normalized, leaseHolder: parsed.leaseHolder, leaseEtag: parsed.leaseEtag }),
      })
      committedSteps.push("snapshot.commit")
    }
    await applyCommitBundleLedgers(projectPath, parsed, touched, committedSteps, updatedLedgers, deps)
    const archivedStale = parsed.archiveStaleDrafts
      ? await runDeferredStaleDraftArchival(projectPath, parsed.chapterNumber, committedSteps, warnings, deps)
      : null
    return {
      ok: true, dryRun: false, chapterNumber: parsed.chapterNumber, draftId: draft.id, formalChapterPath,
      committedSteps, rolledBack: false, acceptResult, snapshotResult,
      ...(archivedStale ? { archivedStale } : {}), updatedLedgers, warnings,
    }
  } catch (err) {
    const errorMessage = toErrorMessage(err)
    logger.warn("mcp:batch-primitives", "chapter.commit_bundle failed; rolling back", { chapterNumber: parsed.chapterNumber, committedSteps, error: errorMessage })
    const rollbackErrors = await rollbackCommitBundle(projectPath, parsed.chapterNumber, backups, touched, deps)
    return {
      ok: false, dryRun: false, chapterNumber: parsed.chapterNumber, draftId: draft.id, formalChapterPath,
      committedSteps, rolledBack: rollbackErrors.length === 0, ...(rollbackErrors.length > 0 ? { rollbackErrors } : {}),
      error: errorMessage, acceptResult, snapshotResult, updatedLedgers: [], warnings,
    }
  }
}

async function assertCommitBundleLease(
  projectPath: string,
  resource: string,
  parsed: ParsedCommitBundleParams,
  deps: ChapterCommitBundleDeps,
): Promise<void> {
  const checkLease = deps.assertLease ?? assertLeaseWritable
  const leaseRes = await checkLease(projectPath, {
    resource,
    ...(parsed.leaseHolder ? { holder: parsed.leaseHolder } : {}),
    ...(parsed.leaseEtag ? { etag: parsed.leaseEtag } : {}),
    readFileText: deps.readFileText,
  })
  if (!leaseRes.ok) {
    throw new Error(
      `LEASE_CONFLICT: 章节资源 ${leaseRes.resource} 已被 ${leaseRes.activeLease.holder} 持有（expiresAt=${leaseRes.activeLease.expiresAt}），请先获取或释放租约`,
    )
  }
}

/** 执行 `chapter.commit_bundle`：单事务原子完成草稿转正、快照入库与多台账增量更新。 */
export async function runChapterCommitBundle(
  projectPath: string, params: Record<string, unknown>, depOverrides?: Partial<ChapterCommitBundleDeps>,
): Promise<ChapterCommitBundleResult> {
  const deps: ChapterCommitBundleDeps = { ...defaultCommitBundleDeps(), ...depOverrides }
  const parsed = parseCommitBundleParams(params)
  validateCommitBundleLedgers(parsed)
  const warnings: string[] = []
  const draft = await resolveBundleDraft(projectPath, parsed.chapterNumber, parsed.draftId, deps)
  if (draft.status === "saved") throw new Error(`DRAFT_ALREADY_SAVED: 草稿 ${draft.id} 已转正，不可重复提交`)
  const gateStatus = resolveDraftGate(draft)
  if (!parsed.force && gateStatus !== "passed") throw new Error(`DRAFT_NOT_READY: 草稿 ${draft.id} 门控状态为 ${gateStatus}，须先通过评审或传 force=true`)
  if (parsed.expectedSha256) {
    const actualSha = await computeCheckpointDigest(draft.content)
    if (actualSha.toLowerCase() !== parsed.expectedSha256.toLowerCase()) {
      throw new Error(`SHA256_MISMATCH: 草稿 ${draft.id} 摘要不匹配（expected=${parsed.expectedSha256}, actual=${actualSha}）`)
    }
  }
  const formalChapterPath = await deps.resolveAdoptionTarget(projectPath, draft, null)
  if (parsed.dryRun) {
    const stagedList = parsed.commitSnapshot ? await deps.listStagedSnapshots(projectPath) : []
    const hasStaged = stagedList.some((s) => s.chapterNumber === parsed.chapterNumber)
    if (parsed.commitSnapshot && !parsed.inlineSnapshot && !hasStaged) {
      warnings.push(`未检测到第 ${parsed.chapterNumber} 章内联或暂存快照，本次提交将跳过 snapshot.commit。`)
    }
    const stepsPlanned = buildPlannedSteps(parsed, hasStaged)
    const [fsStore, subStore] = await Promise.all([
      parsed.foreshadowingUpdates.length > 0 ? deps.loadForeshadowingTracker(projectPath) : Promise.resolve(null),
      parsed.subplotUpdates.length > 0 ? deps.loadSubplotBoard(projectPath) : Promise.resolve(null),
    ])
    validateCommitBundleLedgers(parsed, { foreshadowing: fsStore, subplots: subStore })
    return { ok: true, dryRun: true, chapterNumber: parsed.chapterNumber, draftId: draft.id, formalChapterPath, stepsPlanned, committedSteps: [], rolledBack: false, updatedLedgers: [], warnings }
  }
  return deps.withLock(projectPath, async () => {
    await assertCommitBundleLease(projectPath, `chapter:${parsed.chapterNumber}`, parsed, deps)
    const stagedList = parsed.commitSnapshot ? await deps.listStagedSnapshots(projectPath) : []
    const preExistingStaged = stagedList.find((s) => s.chapterNumber === parsed.chapterNumber) ?? null
    const hasStaged = preExistingStaged !== null
    if (parsed.commitSnapshot && !parsed.inlineSnapshot && !hasStaged) {
      warnings.push(`未检测到第 ${parsed.chapterNumber} 章内联或暂存快照，本次提交将跳过 snapshot.commit。`)
    }
    const willCommitSnap = parsed.commitSnapshot && (Boolean(parsed.inlineSnapshot) || hasStaged)
    if (willCommitSnap) await assertCommitBundleLease(projectPath, "canon", parsed, deps)
    return executeCommitBundleLocked(projectPath, parsed, draft, formalChapterPath, preExistingStaged, willCommitSnap, warnings, deps)
  })
}

// ── 2. batch.prepare_volume_pack ─────────────────────────────────────────────

export interface BatchPrepareVolumePackDeps {
  loadOutlineModel: (projectPath: string) => Promise<{ model: OutlineModel | null; error?: string | null }>
  loadSubplotBoard: (projectPath: string) => Promise<SubplotBoardStore>
  loadForeshadowingTracker: (projectPath: string) => Promise<ForeshadowingStore>
  loadCharacterStates: (projectPath: string) => Promise<CharacterStateStore>
  loadEncounterMatrix: (projectPath: string) => Promise<EncounterMatrixStore>
  loadResourceLedger: (projectPath: string) => Promise<ResourceLedgerStore>
  listChapters: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  readFileText: (path: string) => Promise<string>
}

export interface VolumeOutlineSummary {
  number: number; title: string; arc: string; peakTier: string | null; peakIntensity: number | null; peakClimaxEvent: string | null
  chapterRange: { start: number | null; end: number | null; count: number }
  chapters: Array<{ chapter: number; title: string; arc: string; goal: string }>
}

export interface VolumePackResult {
  ok: true; volumeNumber: number; currentChapter: number
  outlineContext: { modelLoaded: boolean; totalVolumes: number; previousVolume: VolumeOutlineSummary | null; currentVolume: VolumeOutlineSummary | null; nextVolume: VolumeOutlineSummary | null }
  unresolvedSubplots: Array<{ id: string; title: string; status: SubplotStatus; startChapter: number; lastSeenChapter: number | null; targetResolutionChapter: number | null; overdue: boolean; relatedCharacters: string[]; summary: string; latestProgress: string | null }>
  openForeshadowing: Array<{ id: string; name: string; status: ForeshadowingStatus; plantedChapter: number; chaptersOpen: number; advancedChapters: number[]; relatedCharacters: string[]; description: string }>
  castSummary: { total: number; alive: number; deceased: number; activeRecentCount: number; coldCastCount: number; encounterEdgeCount: number; topCharacters: Array<{ characterName: string; currentLocation: string; status: string; lastSeenChapter: number; isAlive: boolean }> }
  callbackCandidates: Array<{ characterName: string; lastSeenChapter: number; chaptersAbsent: number; currentLocation: string; status: string; linkedOpenForeshadowings: string[]; linkedOpenSubplots: string[]; encounterPartners: string[] }>
  economicAndPowerBaseline: {
    resourceCount: number
    resources: Array<{ item: string; currentHolder: string; currentBalance: number | null; unit: string | null; lastAuditedChapter: number | null }>
    powerStates: Array<{ characterName: string; realm: string; stage: string | null; system: string | null; bottleneck: string | null; abilityCount: number; equipmentCount: number }>
    activeFactsSummary: FactsStoreSummary & { sampleActiveFacts: Array<{ id: string; subject: string; predicate: string; object: string; validAt: number }> }
  }
  warnings: string[]; meta: typeof READ_ONLY_BATCH_META
}

const defaultVolumePackDeps = (): BatchPrepareVolumePackDeps => ({
  loadOutlineModel, loadSubplotBoard, loadForeshadowingTracker, loadCharacterStates,
  loadEncounterMatrix, loadResourceLedger, listChapters: (pp) => listScopeFiles(pp, "chapters"), readFileText: readFile,
})

function summarizeVolume(vol: OutlineModelVolume | undefined, maxChapters: number): VolumeOutlineSummary | null {
  if (!vol) return null
  const sorted = [...(vol.chapters ?? [])].sort((a, b) => a.chapter - b.chapter)
  return {
    number: vol.number, title: vol.title, arc: vol.arc, peakTier: vol.peakTier ?? null,
    peakIntensity: typeof vol.peakIntensity === "number" ? vol.peakIntensity : null, peakClimaxEvent: vol.peakClimaxEvent ?? null,
    chapterRange: { start: sorted[0]?.chapter ?? null, end: sorted[sorted.length - 1]?.chapter ?? null, count: sorted.length },
    chapters: sorted.slice(0, maxChapters).map((ch) => ({ chapter: ch.chapter, title: ch.title, arc: ch.arc, goal: ch.prose?.goal ?? "" })),
  }
}

function inferCurrentChapter(explicit: unknown, chapters: ReadonlyArray<{ name: string; path: string }>, characters: readonly CharacterState[]): number {
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 1) return explicit
  let maxCh = 0
  for (const ch of chapters) maxCh = Math.max(maxCh, readDraftChapterNumber(ch.name) ?? readDraftChapterNumber(ch.path) ?? 0)
  for (const c of characters) maxCh = Math.max(maxCh, c.lastSeenChapter ?? 0, c.lastUpdatedChapter ?? 0)
  return Math.max(1, maxCh)
}

function inferVolumeNumber(explicit: unknown, model: OutlineModel | null, currentChapter: number): number {
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 1) return explicit
  if (!model) return 1
  const flat = flattenOutlineChapters(model)
  const exact = flat.find((ch) => ch.chapter === currentChapter)
  if (exact) return exact.volume
  return flat.filter((ch) => ch.chapter <= currentChapter).sort((a, b) => b.chapter - a.chapter)[0]?.volume ?? model.volumes[0]?.number ?? 1
}

function buildCallbackCandidates(
  characters: readonly CharacterState[], encounterStore: EncounterMatrixStore,
  openForeshadowing: ReadonlyArray<{ name: string; relatedCharacters: string[] }>,
  unresolvedSubplots: ReadonlyArray<{ title: string; relatedCharacters: string[] }>,
  currentChapter: number, coldGap: number, maxItems?: number,
): VolumePackResult["callbackCandidates"] {
  const partners = new Map<string, Set<string>>()
  for (const e of encounterStore.edges ?? []) {
    if (!partners.has(e.a)) partners.set(e.a, new Set())
    if (!partners.has(e.b)) partners.set(e.b, new Set())
    partners.get(e.a)!.add(e.b); partners.get(e.b)!.add(e.a)
  }
  const all = characters.filter(isCharacterAliveState).map((c) => {
    const lastSeen = Math.max(c.lastSeenChapter ?? 0, c.lastUpdatedChapter ?? 0)
    return {
      characterName: c.characterName, lastSeenChapter: lastSeen, chaptersAbsent: Math.max(0, currentChapter - lastSeen),
      currentLocation: c.currentLocation, status: c.status,
      linkedOpenForeshadowings: openForeshadowing.filter((f) => f.relatedCharacters.includes(c.characterName)).map((f) => f.name),
      linkedOpenSubplots: unresolvedSubplots.filter((s) => s.relatedCharacters.includes(c.characterName)).map((s) => s.title),
      encounterPartners: [...(partners.get(c.characterName) ?? [])].slice(0, 6),
    }
  }).filter((c) => c.chaptersAbsent >= coldGap).sort((a, b) =>
    b.linkedOpenForeshadowings.length + b.linkedOpenSubplots.length - (a.linkedOpenForeshadowings.length + a.linkedOpenSubplots.length)
    || b.chaptersAbsent - a.chaptersAbsent,
  )
  return typeof maxItems === "number" ? all.slice(0, maxItems) : all
}

async function readActiveFactsSummary(
  projectPath: string, readFileText: (path: string) => Promise<string>, maxItems: number, warnings: string[],
): Promise<VolumePackResult["economicAndPowerBaseline"]["activeFactsSummary"]> {
  const empty = { total: 0, active: 0, superseded: 0, expired: 0, sampleActiveFacts: [] }
  try {
    const parsed = JSON.parse(await readFileText(`${projectRoot(projectPath)}/.novel/facts.json`)) as {
      facts?: Array<{ id: string; subject: string; predicate: string; object: string; valid_at: number; invalid_at?: number; expired_at?: number; supersededBy?: string; reference_time: number; episodes: number[]; source: string }>
      episodes?: Array<{ chapter: number; fact_ids: string[] }>; next_id?: number
    }
    if (!parsed || !Array.isArray(parsed.facts)) return empty
    const summary = summarizeFactsStore({ schema_version: "facts/1.0", facts: parsed.facts, episodes: Array.isArray(parsed.episodes) ? parsed.episodes : [], next_id: typeof parsed.next_id === "number" ? parsed.next_id : 1 })
    const sampleActiveFacts = parsed.facts.filter((f) => f.expired_at === undefined && f.invalid_at === undefined && f.supersededBy === undefined)
      .sort((a, b) => b.valid_at - a.valid_at).slice(0, maxItems).map((f) => ({ id: f.id, subject: f.subject, predicate: f.predicate, object: f.object, validAt: f.valid_at }))
    return { ...summary, sampleActiveFacts }
  } catch (err) {
    logger.info("mcp:batch-primitives", "facts.json unavailable for volume pack", { error: toErrorMessage(err) })
    warnings.push("facts.json 未就绪，已跳过活跃事实摘要。")
    return empty
  }
}

async function loadVolumePackSources(projectPath: string, maxItems: number, deps: BatchPrepareVolumePackDeps, warnings: string[]) {
  const safe = <T>(label: string, p: Promise<T>, fb: T): Promise<T> => p.catch((e) => { warnings.push(`${label} 读取降级：${toErrorMessage(e)}`); return fb })
  const [outlineRes, subplotStore, foreshadowStore, charStore, encounterStore, resourceStore, chapters, activeFactsSummary] = await Promise.all([
    safe("outline-model", deps.loadOutlineModel(projectPath), { model: null as OutlineModel | null }),
    safe("subplot-board", deps.loadSubplotBoard(projectPath), { items: [] as Subplot[], lastUpdated: "" }),
    safe("foreshadowing-tracker", deps.loadForeshadowingTracker(projectPath), { items: [] as Foreshadowing[], lastUpdated: "" }),
    safe("character-states", deps.loadCharacterStates(projectPath), { characters: [] as CharacterState[], lastUpdated: "" }),
    safe("encounter-matrix", deps.loadEncounterMatrix(projectPath), { edges: [], lastUpdated: "" } as EncounterMatrixStore),
    safe("resource-ledger", deps.loadResourceLedger(projectPath), { entries: [], lastUpdated: "" } as ResourceLedgerStore),
    safe("chapters", deps.listChapters(projectPath), [] as Array<{ name: string; path: string }>),
    readActiveFactsSummary(projectPath, deps.readFileText, maxItems, warnings),
  ])
  return { outlineRes, subplotStore, foreshadowStore, charStore, encounterStore, resourceStore, chapters, activeFactsSummary }
}

/** 执行 `batch.prepare_volume_pack`：100% 只读单往返聚合卷间规划、未收束支线/伏笔、冷角回召候选与经济/战力基线。 */
export async function runBatchPrepareVolumePack(
  projectPath: string, params: Record<string, unknown> = {}, depOverrides?: Partial<BatchPrepareVolumePackDeps>,
): Promise<VolumePackResult> {
  const deps: BatchPrepareVolumePackDeps = { ...defaultVolumePackDeps(), ...depOverrides }
  const coldGap = typeof params.coldCastGapChapters === "number" && Number.isInteger(params.coldCastGapChapters) && params.coldCastGapChapters >= 1 ? params.coldCastGapChapters : 8
  const maxItems = typeof params.maxItemsPerSection === "number" && Number.isInteger(params.maxItemsPerSection) ? Math.max(1, Math.min(100, params.maxItemsPerSection)) : 20
  const warnings: string[] = []
  const src = await loadVolumePackSources(projectPath, maxItems, deps, warnings)
  const characters = src.charStore.characters ?? []
  const currentChapter = inferCurrentChapter(params.currentChapter ?? params.chapterNumber, src.chapters, characters)
  const model = src.outlineRes.model
  const volumeNumber = inferVolumeNumber(params.volumeNumber, model, currentChapter)
  const volumes = model?.volumes ?? []
  const unresolvedSubplots = (src.subplotStore.items ?? []).filter((s) => s.status !== "resolved" && !s.abandoned)
    .map((s) => ({ id: s.id, title: s.title, status: s.status, startChapter: s.startChapter, lastSeenChapter: s.lastSeenChapter ?? null, targetResolutionChapter: s.targetResolutionChapter ?? null, overdue: typeof s.targetResolutionChapter === "number" && s.targetResolutionChapter <= currentChapter, relatedCharacters: [...(s.relatedCharacters ?? [])], summary: s.summary, latestProgress: s.progress?.length ? s.progress[s.progress.length - 1]! : null }))
    .sort((a, b) => Number(b.overdue) - Number(a.overdue) || (a.lastSeenChapter ?? a.startChapter) - (b.lastSeenChapter ?? b.startChapter)).slice(0, maxItems)
  const openForeshadowing = (src.foreshadowStore.items ?? []).filter((f) => f.status === "planted" || f.status === "advanced")
    .map((f) => ({ id: f.id, name: f.name, status: f.status, plantedChapter: f.plantedChapter, chaptersOpen: Math.max(0, currentChapter - f.plantedChapter), advancedChapters: [...(f.advancedChapters ?? [])], relatedCharacters: [...(f.relatedCharacters ?? [])], description: f.description }))
    .sort((a, b) => b.chaptersOpen - a.chaptersOpen).slice(0, maxItems)
  const aliveChars = characters.filter(isCharacterAliveState)
  const allCallbackCandidates = buildCallbackCandidates(characters, src.encounterStore, openForeshadowing, unresolvedSubplots, currentChapter, coldGap)
  const coldCastCount = allCallbackCandidates.length
  const activeRecentCount = Math.max(0, aliveChars.length - coldCastCount)
  const callbackCandidates = allCallbackCandidates.slice(0, maxItems)
  const topCharacters = [...characters].sort((a, b) => Math.max(b.lastSeenChapter ?? 0, b.lastUpdatedChapter ?? 0) - Math.max(a.lastSeenChapter ?? 0, a.lastUpdatedChapter ?? 0))
    .slice(0, maxItems).map((c) => ({ characterName: c.characterName, currentLocation: c.currentLocation, status: c.status, lastSeenChapter: Math.max(c.lastSeenChapter ?? 0, c.lastUpdatedChapter ?? 0), isAlive: isCharacterAliveState(c) }))
  const powerStates = aliveChars.filter((c) => Boolean(c.cultivation?.realm) || (c.abilities?.length ?? 0) > 0 || (c.equipment?.length ?? 0) > 0).slice(0, maxItems)
    .map((c) => ({ characterName: c.characterName, realm: c.cultivation?.realm ?? "", stage: c.cultivation?.stage ?? null, system: c.cultivation?.system ?? null, bottleneck: c.cultivation?.bottleneck ?? null, abilityCount: c.abilities?.length ?? 0, equipmentCount: c.equipment?.length ?? 0 }))
  const resources = (src.resourceStore.entries ?? []).slice(0, maxItems)
    .map((r) => ({ item: r.item, currentHolder: r.currentHolder, currentBalance: typeof r.currentBalance === "number" ? r.currentBalance : null, unit: r.unit ?? null, lastAuditedChapter: typeof r.lastAuditedChapter === "number" ? r.lastAuditedChapter : null }))

  return {
    ok: true, volumeNumber, currentChapter,
    outlineContext: { modelLoaded: model !== null, totalVolumes: volumes.length, previousVolume: summarizeVolume(volumes.find((v) => v.number === volumeNumber - 1), maxItems), currentVolume: summarizeVolume(volumes.find((v) => v.number === volumeNumber), maxItems), nextVolume: summarizeVolume(volumes.find((v) => v.number === volumeNumber + 1), maxItems) },
    unresolvedSubplots, openForeshadowing,
    castSummary: { total: characters.length, alive: aliveChars.length, deceased: characters.length - aliveChars.length, activeRecentCount, coldCastCount, encounterEdgeCount: src.encounterStore.edges?.length ?? 0, topCharacters },
    callbackCandidates, economicAndPowerBaseline: { resourceCount: src.resourceStore.entries?.length ?? 0, resources, powerStates, activeFactsSummary: src.activeFactsSummary },
    warnings, meta: READ_ONLY_BATCH_META,
  }
}

// ── 3. review.compare_revisions ──────────────────────────────────────────────

export interface RevisionInputSpec {
  draftId?: string; text?: string; filePath?: string; label?: string; dimensionScores?: Partial<Record<SixReviewDimensionKey, number>>
}

export interface ReviewCompareRevisionsDeps {
  listDrafts: (projectPath: string) => Promise<ChapterDraft[]>
  readDraft: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  listChapters: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  readFileText: (path: string) => Promise<string>
  loadStatus: (projectPath: string) => Promise<NovelSessionStatus | null>
  runMechanicalGate: (input: MechanicalGateInput) => Promise<MechanicalGateAnyReport>
  runL9Diagnose: (projectPath: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>
}

export interface RevisionSideSummary {
  kind: "draft" | "file" | "inline"; label: string; draftId?: string; filePath?: string; sha256: string
  verdict: MechanicalGateAnyReport["verdict"]; blockingGate: MechanicalGateAnyReport["blockingGate"]
  p0ErrorCount: number; p0WarningCount: number; p1ErrorCount: number; p1WarningCount: number; slopPenalty: number
  l9Flags: string[]; l9Overall: number | null; l9Scores: Partial<Record<SixReviewDimensionKey, number>>
  wordCount: number; paragraphCount: number; avgParagraphChars: number; paraSd: number
}

export interface ReviewCompareRevisionsResult {
  ok: true; winner: "draftA" | "draftB" | "tie"; regressionDetected: boolean; regressionReasons: string[]; summary: string
  draftA: RevisionSideSummary; draftB: RevisionSideSummary
  comparison: {
    mechanicalDiff: { p0ErrorDelta: number; p0WarningDelta: number; p1ErrorDelta: number; p1WarningDelta: number; slopPenaltyDelta: number; fixedIssues: MechanicalGateIssue[]; introducedIssues: MechanicalGateIssue[]; persistedIssueCount: number }
    l9Diff: { flagCountDelta: number; fixedFlags: string[]; introducedFlags: string[]; overallDelta: number | null; dimensionDeltas: Partial<Record<SixReviewDimensionKey, number>> }
    rhythmDiff: { wordCountDelta: number; paragraphCountDelta: number; avgParagraphCharsDelta: number; paraSdDelta: number }
  }
  meta: typeof READ_ONLY_BATCH_META
}

interface ResolvedRevisionInput {
  kind: "draft" | "file" | "inline"; label: string; text: string; draftId?: string; filePath?: string
  chapterNumber?: number; dimensionScores?: Partial<Record<SixReviewDimensionKey, number>>
}

const defaultCompareRevisionsDeps = (): ReviewCompareRevisionsDeps => ({
  listDrafts: listChapterDrafts, readDraft: readChapterDraftById, listChapters: (pp) => listScopeFiles(pp, "chapters"),
  readFileText: readFile, loadStatus: loadNovelSessionStatus, runMechanicalGate: (input) => runMechanicalGateForMcp(input),
  runL9Diagnose: (pp, p) => runReviewL9Diagnose(pp, p, { listDrafts: listChapterDrafts, readDraft: readChapterDraftById, listChapters: (path) => listScopeFiles(path, "chapters"), readFileText: readFile, loadStatus: loadNovelSessionStatus }),
})

function normalizeBoundaryPath(raw: string): string {
  const slash = raw.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "")
  return /^[A-Z]:\//.test(slash) ? `${slash[0]!.toLowerCase()}${slash.slice(1)}` : slash
}

function assertSafeFilePath(projectPath: string, filePath: string, side: string): string {
  const trimmed = filePath.trim()
  if (!trimmed || /[\x00-\x1f]/.test(trimmed) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) {
    throw new Error(`review.compare_revisions: ${side} 文件路径非法：${filePath}`)
  }
  const rootNorm = normalizeBoundaryPath(projectRoot(projectPath))
  if (!rootNorm) {
    throw new Error(`review.compare_revisions: ${side} 文件路径非法（项目根目录为空）：${filePath}`)
  }
  // 拒绝 UNC 网络路径与 Windows 无斜杠盘符相对路径（如 C:foo）
  if (/^(?:\/\/|\\\\)/.test(trimmed) || /^[a-zA-Z]:(?![\\/])/.test(trimmed)) {
    throw new Error(`review.compare_revisions: ${side} 文件路径非法：${filePath}`)
  }
  const isAbsolute = /^([a-zA-Z]:[\\/]|\/)/.test(trimmed)
  const normalizedTarget = isAbsolute
    ? normalizeBoundaryPath(trimmed)
    : normalizeBoundaryPath(`${rootNorm}/${trimmed.replace(/^(?:\.[\\/])+/, "")}`)
  const rootPrefix = `${rootNorm}/`
  const targetCmp = /^[a-z]:\//.test(rootNorm) ? normalizedTarget.toLowerCase() : normalizedTarget
  const prefixCmp = /^[a-z]:\//.test(rootNorm) ? rootPrefix.toLowerCase() : rootPrefix
  if (!targetCmp.startsWith(prefixCmp) || targetCmp.length <= prefixCmp.length) {
    throw new Error(`review.compare_revisions: ${side} 文件路径非法（超出项目根目录边界）：${filePath}`)
  }
  return normalizedTarget
}

async function resolveDraftRecord(projectPath: string, draftId: string, deps: ReviewCompareRevisionsDeps): Promise<ChapterDraft | null> {
  return (await deps.readDraft(projectPath, draftId)) ?? (await deps.listDrafts(projectPath)).find((d) => d.id === draftId) ?? null
}

async function resolveStringRevisionSide(
  projectPath: string, raw: string, side: "draftA" | "draftB",
  scores: Partial<Record<SixReviewDimensionKey, number>> | undefined, deps: ReviewCompareRevisionsDeps,
): Promise<ResolvedRevisionInput> {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error(`review.compare_revisions: ${side} 不能为空`)
  if (DRAFT_ID_PATTERN.test(trimmed)) {
    const found = await resolveDraftRecord(projectPath, trimmed, deps)
    if (found) return { kind: "draft", label: found.chapterName || found.id, text: found.content, draftId: found.id, chapterNumber: readDraftChapterNumber(found.chapterName), ...omitUndefined({ dimensionScores: scores }) }
    if (/^draft[_-]/i.test(trimmed)) throw new Error(`DRAFT_NOT_FOUND: ${side} 找不到草稿 ${trimmed}`)
  }
  if (/[\\/]/.test(trimmed) || /\.(md|txt)$/i.test(trimmed)) {
    const safe = assertSafeFilePath(projectPath, trimmed, side)
    return { kind: "file", label: safe, text: await deps.readFileText(safe), filePath: safe, chapterNumber: readDraftChapterNumber(safe), ...omitUndefined({ dimensionScores: scores }) }
  }
  return { kind: "inline", label: side, text: raw, ...omitUndefined({ dimensionScores: scores }) }
}

async function resolveObjectRevisionSide(
  projectPath: string, spec: RevisionInputSpec, side: "draftA" | "draftB",
  fallbackScores: Partial<Record<SixReviewDimensionKey, number>> | undefined, deps: ReviewCompareRevisionsDeps,
): Promise<ResolvedRevisionInput> {
  const dimensionScores = spec.dimensionScores ?? fallbackScores
  const label = spec.label?.trim()
  if (typeof spec.text === "string" && spec.text.trim()) {
    return { kind: "inline", label: label || side, text: spec.text, ...omitUndefined({ draftId: spec.draftId, dimensionScores }) }
  }
  if (typeof spec.draftId === "string" && spec.draftId.trim()) {
    const draftId = spec.draftId.trim()
    if (!DRAFT_ID_PATTERN.test(draftId)) throw new Error(`review.compare_revisions: ${side} 非法 draftId：${draftId}`)
    const found = await resolveDraftRecord(projectPath, draftId, deps)
    if (!found) throw new Error(`DRAFT_NOT_FOUND: ${side} 找不到草稿 ${draftId}`)
    return { kind: "draft", label: label || found.chapterName || found.id, text: found.content, draftId: found.id, chapterNumber: readDraftChapterNumber(found.chapterName), ...omitUndefined({ dimensionScores }) }
  }
  if (typeof spec.filePath === "string" && spec.filePath.trim()) {
    const safe = assertSafeFilePath(projectPath, spec.filePath, side)
    return { kind: "file", label: label || safe, text: await deps.readFileText(safe), filePath: safe, chapterNumber: readDraftChapterNumber(safe), ...omitUndefined({ dimensionScores }) }
  }
  throw new Error(`review.compare_revisions: ${side} 须包含 draftId、text 或 filePath 之一`)
}

async function resolveRevisionSide(
  projectPath: string, raw: unknown, side: "draftA" | "draftB", fallbackScores: unknown, deps: ReviewCompareRevisionsDeps,
): Promise<ResolvedRevisionInput> {
  const scores = isPlainObject(fallbackScores) ? (fallbackScores as Partial<Record<SixReviewDimensionKey, number>>) : undefined
  if (typeof raw === "string") return resolveStringRevisionSide(projectPath, raw, side, scores, deps)
  if (isPlainObject(raw)) return resolveObjectRevisionSide(projectPath, raw as RevisionInputSpec, side, scores, deps)
  throw new Error(`review.compare_revisions: 必须提供 ${side}（draftId、文件路径、正文文本或对象描述）`)
}

function measureTextRhythm(text: string): { wordCount: number; paragraphCount: number; avgParagraphChars: number; paraSd: number } {
  const lengths = text.split(/\r?\n+/).map((l) => Array.from(l.replace(/\s+/g, "")).length).filter((n) => n > 0)
  const wordCount = lengths.reduce((sum, n) => sum + n, 0)
  if (lengths.length === 0) return { wordCount: 0, paragraphCount: 0, avgParagraphChars: 0, paraSd: 0 }
  const avg = wordCount / lengths.length
  const variance = lengths.reduce((sum, n) => sum + (n - avg) ** 2, 0) / lengths.length
  return { wordCount, paragraphCount: lengths.length, avgParagraphChars: Number(avg.toFixed(1)), paraSd: Number(Math.sqrt(variance).toFixed(2)) }
}

const issueFingerprint = (i: MechanicalGateIssue): string => `${i.priority}|${i.gate}|${i.type}|${i.message.trim()}`
const extractSlopPenalty = (r: MechanicalGateAnyReport): number =>
  "metricsSummary" in r && r.metricsSummary ? r.metricsSummary.slopPenalty : "metrics" in r && r.metrics?.slop ? r.metrics.slop.penalty : 0
const gateVerdictScore = (v: string): number => (v === "mechanical_pass_pending_semantic" || v === "pass" ? 2 : v === "warning" ? 1 : 0)

function buildSideSummary(side: ResolvedRevisionInput, sha256: string, gate: MechanicalGateAnyReport, l9Raw: Record<string, unknown>): RevisionSideSummary {
  const rhythm = measureTextRhythm(side.text)
  const paraSd = typeof gate.paragraphRhythm?.paraSd === "number" ? Number(gate.paragraphRhythm.paraSd.toFixed(2)) : rhythm.paraSd
  const diag = l9Raw.structuralDiagnosis as L9StructuralDiagnosis | undefined
  const snap = l9Raw.snapshot as TrackL9Snapshot | undefined
  const l9Overall = typeof snap?.calibratedOverall === "number" ? snap.calibratedOverall : typeof snap?.rawOverall === "number" ? snap.rawOverall : null
  return {
    kind: side.kind, label: side.label, ...omitUndefined({ draftId: side.draftId, filePath: side.filePath }),
    sha256, verdict: gate.verdict, blockingGate: gate.blockingGate,
    p0ErrorCount: gate.summary.p0ErrorCount, p0WarningCount: gate.summary.p0WarningCount,
    p1ErrorCount: gate.summary.p1ErrorCount, p1WarningCount: gate.summary.p1WarningCount,
    slopPenalty: Number(extractSlopPenalty(gate).toFixed(2)), l9Flags: Array.isArray(diag?.flags) ? [...diag.flags] : [],
    l9Overall, l9Scores: { ...(snap?.rawScores ?? {}) },
    wordCount: rhythm.wordCount, paragraphCount: rhythm.paragraphCount, avgParagraphChars: rhythm.avgParagraphChars, paraSd,
  }
}

function computeComparisonDecision(a: RevisionSideSummary, b: RevisionSideSummary): { winner: "draftA" | "draftB" | "tie"; regressionDetected: boolean; regressionReasons: string[] } {
  const regressionReasons: string[] = []
  if (b.p0ErrorCount > a.p0ErrorCount) regressionReasons.push(`P0 一致性阻断错误增加（${a.p0ErrorCount} -> ${b.p0ErrorCount}）`)
  if (b.p1ErrorCount > a.p1ErrorCount) regressionReasons.push(`P1 反 AI 阻断错误增加（${a.p1ErrorCount} -> ${b.p1ErrorCount}）`)
  if (gateVerdictScore(b.verdict) < gateVerdictScore(a.verdict)) regressionReasons.push(`机械门控结论退化（${a.verdict} -> ${b.verdict}）`)
  if (a.l9Overall !== null && b.l9Overall !== null && b.l9Overall < a.l9Overall - 0.05) regressionReasons.push(`L9 综合分下降（${a.l9Overall.toFixed(2)} -> ${b.l9Overall.toFixed(2)}）`)
  const scoreDiff = a.l9Overall !== null && b.l9Overall !== null && Math.abs(b.l9Overall - a.l9Overall) >= 0.05 ? b.l9Overall - a.l9Overall : 0
  const slopDiff = Math.abs(a.slopPenalty - b.slopPenalty) >= 0.2 ? a.slopPenalty - b.slopPenalty : 0
  const firstNonZero = [
    a.p0ErrorCount - b.p0ErrorCount, a.p1ErrorCount - b.p1ErrorCount, gateVerdictScore(b.verdict) - gateVerdictScore(a.verdict),
    a.p0WarningCount - b.p0WarningCount, scoreDiff, a.l9Flags.length - b.l9Flags.length, slopDiff, a.p1WarningCount - b.p1WarningCount,
  ].find((d) => d !== 0) ?? 0
  return { winner: firstNonZero > 0 ? "draftB" : firstNonZero < 0 ? "draftA" : "tie", regressionDetected: regressionReasons.length > 0, regressionReasons }
}

function buildComparisonMetrics(
  summaryA: RevisionSideSummary, summaryB: RevisionSideSummary, gateA: MechanicalGateAnyReport, gateB: MechanicalGateAnyReport,
): ReviewCompareRevisionsResult["comparison"] {
  const keysA = new Set(gateA.issues.map(issueFingerprint)); const keysB = new Set(gateB.issues.map(issueFingerprint))
  const flagsA = new Set(summaryA.l9Flags); const flagsB = new Set(summaryB.l9Flags)
  const dimensionDeltas: Partial<Record<SixReviewDimensionKey, number>> = {}
  for (const dim of SIX_DIM_KEYS) {
    const sa = summaryA.l9Scores[dim]; const sb = summaryB.l9Scores[dim]
    if (typeof sa === "number" && typeof sb === "number") dimensionDeltas[dim] = Number((sb - sa).toFixed(2))
  }
  const overallDelta = summaryA.l9Overall !== null && summaryB.l9Overall !== null ? Number((summaryB.l9Overall - summaryA.l9Overall).toFixed(2)) : null
  return {
    mechanicalDiff: {
      p0ErrorDelta: summaryB.p0ErrorCount - summaryA.p0ErrorCount, p0WarningDelta: summaryB.p0WarningCount - summaryA.p0WarningCount,
      p1ErrorDelta: summaryB.p1ErrorCount - summaryA.p1ErrorCount, p1WarningDelta: summaryB.p1WarningCount - summaryA.p1WarningCount,
      slopPenaltyDelta: Number((summaryB.slopPenalty - summaryA.slopPenalty).toFixed(2)),
      fixedIssues: gateA.issues.filter((i) => !keysB.has(issueFingerprint(i))),
      introducedIssues: gateB.issues.filter((i) => !keysA.has(issueFingerprint(i))),
      persistedIssueCount: gateB.issues.filter((i) => keysA.has(issueFingerprint(i))).length,
    },
    l9Diff: { flagCountDelta: summaryB.l9Flags.length - summaryA.l9Flags.length, fixedFlags: summaryA.l9Flags.filter((f) => !flagsB.has(f)), introducedFlags: summaryB.l9Flags.filter((f) => !flagsA.has(f)), overallDelta, dimensionDeltas },
    rhythmDiff: { wordCountDelta: summaryB.wordCount - summaryA.wordCount, paragraphCountDelta: summaryB.paragraphCount - summaryA.paragraphCount, avgParagraphCharsDelta: Number((summaryB.avgParagraphChars - summaryA.avgParagraphChars).toFixed(1)), paraSdDelta: Number((summaryB.paraSd - summaryA.paraSd).toFixed(2)) },
  }
}

/** 执行 `review.compare_revisions`：100% 只读并排比对两版草稿/正文（机械门控 P0/P1 diff + L9 结构/分数差值 + 节奏变化）。 */
export async function runReviewCompareRevisions(
  projectPath: string, params: Record<string, unknown>, depOverrides?: Partial<ReviewCompareRevisionsDeps>,
): Promise<ReviewCompareRevisionsResult> {
  const deps: ReviewCompareRevisionsDeps = { ...defaultCompareRevisionsDeps(), ...depOverrides }
  const [sideA, sideB] = await Promise.all([
    resolveRevisionSide(projectPath, params.draftA ?? params.draftAId ?? params.textA ?? params.filePathA, "draftA", params.scoresA, deps),
    resolveRevisionSide(projectPath, params.draftB ?? params.draftBId ?? params.textB ?? params.filePathB, "draftB", params.scoresB, deps),
  ])
  const chapterNumber = typeof params.chapterNumber === "number" && Number.isInteger(params.chapterNumber) && params.chapterNumber >= 1 ? params.chapterNumber : sideB.chapterNumber ?? sideA.chapterNumber
  const [shaA, shaB, gateA, gateB, l9A, l9B] = await Promise.all([
    computeCheckpointDigest(sideA.text), computeCheckpointDigest(sideB.text),
    deps.runMechanicalGate({ projectPath, text: sideA.text, chapterNumber, detailLevel: "compact" }),
    deps.runMechanicalGate({ projectPath, text: sideB.text, chapterNumber, detailLevel: "compact" }),
    deps.runL9Diagnose(projectPath, { text: sideA.text, ...omitUndefined({ draftId: sideA.draftId, dimensionScores: sideA.dimensionScores }) }),
    deps.runL9Diagnose(projectPath, { text: sideB.text, ...omitUndefined({ draftId: sideB.draftId, dimensionScores: sideB.dimensionScores }) }),
  ])
  const summaryA = buildSideSummary(sideA, shaA, gateA, l9A)
  const summaryB = buildSideSummary(sideB, shaB, gateB, l9B)
  const comparison = buildComparisonMetrics(summaryA, summaryB, gateA, gateB)
  const { winner, regressionDetected, regressionReasons } = computeComparisonDecision(summaryA, summaryB)
  const summary = winner === "draftB"
    ? `draftB（${summaryB.label}）胜出：消除 ${comparison.mechanicalDiff.fixedIssues.length} 项机械问题，无退化。`
    : winner === "draftA"
      ? `draftA（${summaryA.label}）胜出${regressionDetected ? `，draftB 检测到退化：${regressionReasons.join("；")}` : ""}。`
      : "两版势均力敌（tie）：P0/P1 门控与 L9 指标无显著差异。"
  return { ok: true, winner, regressionDetected, regressionReasons, summary, draftA: summaryA, draftB: summaryB, comparison, meta: READ_ONLY_BATCH_META }
}
