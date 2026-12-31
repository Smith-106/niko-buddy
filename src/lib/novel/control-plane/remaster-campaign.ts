// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * remaster-campaign.ts — 大规模跨卷精修战役编排器（Issue #212，零 LLM 纯 TS）。
 *
 * - 持久化数据落盘于 `.novel/remaster-campaigns.json`（`withProjectLock` + `writeFileAtomic`，支持全 DI）；
 * - 支持跨卷离散非连续目标章号（去重升序）、单章独立重制配额、基线正文 SHA-256 与待修队列排序；
 * - 提供 `evaluateRemasterCommitGates` 前置三闸校验：
 *   1. 下游 `facts` 引用锚点防静默删失；
 *   2. 禁止复活已 `resolved` 伏笔；
 *   3. 章节目录唯一章号归一校验（同章号多份 `.md` 立即返回 `DUPLICATE_CHAPTER_FILE_CONFLICT` 阻断）。
 */

import {
  createDirectory,
  fileExists,
  listDirectory,
  readFile,
  writeFileAtomic,
} from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import { extractChapterNumber, flattenMdFilesBase } from "../chapter/chapter-utils"
import { withProjectLock } from "../novel-locks"

/** 精修战役持久化相对路径。 */
const REMASTER_CAMPAIGNS_REL_PATH = ".novel/remaster-campaigns.json"

/** 默认单章独立重制配额（独立于新写 `HARD_FUSE_LIMIT = 5`）。 */
const DEFAULT_REMASTER_QUOTA_PER_CHAPTER = 10

const MIN_CAMPAIGN_QUOTA = 1
const MAX_CAMPAIGN_QUOTA = 50
const CAMPAIGN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/

export type RemasterChapterStatus =
  | "pending"
  | "in_progress"
  | "verified"
  | "completed"
  | "blocked"

export interface LockedDownstreamFact {
  /** 事实唯一标识（如 facts.json 中的 factId）。 */
  factId: string
  /** 可选：该事实产生或锚定的章节号；省略时适用于所有小于下游引用章号的章节。 */
  sourceChapter?: number
  /** 引用该事实的下游章节号列表。 */
  referencedByChapters: number[]
  /** 必须在正文或快照中保有的关键锚点短语。 */
  anchorText: string
  /** 可选：主体名称（用于诊断展示）。 */
  subject?: string
  /** 可选：谓词（用于诊断展示）。 */
  predicate?: string
}

export interface LockedResolvedForeshadowing {
  /** 伏笔唯一标识。 */
  foreshadowingId: string
  /** 伏笔名称/核心关键词。 */
  name: string
  /** 已回收结案的章节号。 */
  resolvedChapter: number
}

export interface RemasterCampaign {
  campaignId: string
  name?: string
  /** 允许跨卷离散非连续章号，去重升序排列。 */
  targetChapters: number[]
  /** 单章独立重制修订配额。 */
  quotaPerChapter: number
  /** 战役基线正文 SHA-256（按章号索引）。 */
  baselineSha256ByChapter: Record<number, string>
  /** 锁定的下游事实引用锚点列表。 */
  lockedDownstreamFacts: LockedDownstreamFact[]
  /** 锁定的已结案伏笔列表（禁止复活）。 */
  lockedResolvedForeshadowings: LockedResolvedForeshadowing[]
  /** 各目标章当前状态。 */
  statusByChapter: Record<number, RemasterChapterStatus>
  createdAt: string
  updatedAt: string
}

export interface RemasterCampaignStore {
  schemaVersion: 1
  campaigns: Record<string, RemasterCampaign>
}

export interface RemasterCampaignFsDeps {
  readFile?: typeof readFile
  writeFileAtomic?: typeof writeFileAtomic
  createDirectory?: typeof createDirectory
  listDirectory?: typeof listDirectory
  fileExists?: typeof fileExists
  now?: () => string
}

export interface UpsertRemasterCampaignInput {
  campaignId: string
  name?: string
  targetChapters: readonly number[]
  quotaPerChapter?: number
  baselineSha256ByChapter?: Readonly<Record<number, string>>
  lockedDownstreamFacts?: readonly LockedDownstreamFact[]
  lockedResolvedForeshadowings?: readonly LockedResolvedForeshadowing[]
  statusByChapter?: Readonly<Record<number, RemasterChapterStatus>>
}

export interface AdvanceRemasterChapterInput {
  campaignId: string
  chapterNumber: number
  status: RemasterChapterStatus
  baselineSha256?: string
}

export interface QueryRemasterQueueOptions {
  /** 指定战役 ID；省略时聚合全部战役的章节队列。 */
  campaignId?: string
  /** 可选：各章节最新综合评分，用于待修队列低分优先排序。 */
  scoresByChapter?: Readonly<Record<number, number>>
  /** 是否包含已完成（completed）章节，默认 false。 */
  includeCompleted?: boolean
  /** 返回队列条数上限。 */
  limit?: number
}

export interface RemasterQueueItem {
  campaignId: string
  campaignName?: string
  chapterNumber: number
  status: RemasterChapterStatus
  quotaPerChapter: number
  score: number | null
  baselineSha256: string | null
  lockedFactCount: number
}

export interface RemasterQueueResult {
  campaigns: RemasterCampaign[]
  items: RemasterQueueItem[]
  counts: Record<RemasterChapterStatus, number>
  totalTargetChapters: number
  remainingCount: number
}

export interface RemasterSnapshotCandidate {
  /** 新快照提取出的事实/摘要文本（与正文一起参与下游事实锚点核验）。 */
  factTexts?: readonly string[]
  /** 新快照或结构化状态声明的伏笔列表。 */
  foreshadowings?: readonly {
    id?: string
    name: string
    status: string
  }[]
  /** 原始伏笔变更文本（如「埋设：xxx」/「推进：xxx」）。 */
  foreshadowingChanges?: readonly string[]
}

export type RemasterGateErrorCode =
  | "CAMPAIGN_NOT_FOUND"
  | "DOWNSTREAM_FACT_ANCHOR_MISSING"
  | "RESOLVED_FORESHADOWING_RESURRECTED"
  | "DUPLICATE_CHAPTER_FILE_CONFLICT"

export interface RemasterGateViolation {
  gate: "downstream_facts" | "resolved_foreshadowings" | "unique_chapter_file" | "campaign"
  errorCode: RemasterGateErrorCode
  message: string
  chapterNumber: number
  refId?: string
  conflictingPaths?: string[]
  referencedByChapters?: number[]
}

export interface EvaluateRemasterCommitGatesInput {
  projectPath: string
  chapterNumber: number
  content: string
  /** 可直接传入已加载的战役对象，或传 `campaignId` 从磁盘加载。 */
  campaign?: RemasterCampaign
  campaignId?: string
  snapshotCandidate?: RemasterSnapshotCandidate
  /** 可选：覆盖扫描的章节目录列表，默认扫描 `QM/chapters` 与 `wiki/chapters`。 */
  chapterDirs?: readonly string[]
}

export interface RemasterCommitGatesResult {
  passed: boolean
  chapterNumber: number
  campaignId: string | null
  blockingErrorCodes: RemasterGateErrorCode[]
  violations: RemasterGateViolation[]
  gates: {
    downstreamFacts: { passed: boolean; checkedCount: number; violationCount: number }
    resolvedForeshadowings: { passed: boolean; checkedCount: number; violationCount: number }
    uniqueChapterFile: {
      passed: boolean
      scannedFileCount: number
      duplicateChapters: Record<number, string[]>
      errorCode: "DUPLICATE_CHAPTER_FILE_CONFLICT" | null
    }
  }
}

const REVIVAL_STATUS_SET = new Set(["planted", "active", "open", "advanced", "reopened"])
const REVIVAL_TEXT_MARKER_RE =
  /(?:^|[\s:：(\[【])(?:埋设|新埋|重新埋设|开启|重新开启|推进|复活|未回收|活跃|planted|active|open|advanced|reopened)(?:$|[\s:：)\]】，。；;,])/i
const RESOLVED_TEXT_MARKER_RE =
  /(?:已回收|回收|结案|已结案|完结|resolved|closed|abandoned)/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
}

function isRemasterChapterStatus(value: unknown): value is RemasterChapterStatus {
  return value === "pending"
    || value === "in_progress"
    || value === "verified"
    || value === "completed"
    || value === "blocked"
}

function normalizeProjectRoot(projectPath: string): string {
  return normalizePath(projectPath).replace(/\/+$/, "")
}

function campaignStorePath(projectPath: string): string {
  return `${normalizeProjectRoot(projectPath)}/${REMASTER_CAMPAIGNS_REL_PATH}`
}

function normalizeCampaignId(raw: string): string {
  const trimmed = raw.trim()
  if (!CAMPAIGN_ID_RE.test(trimmed)) {
    throw new Error(`Invalid campaignId "${raw}": must match ${CAMPAIGN_ID_RE.source}`)
  }
  return trimmed
}

function normalizeTargetChapters(chapters: readonly number[]): number[] {
  const unique = new Set<number>()
  for (const ch of chapters) {
    if (!isPositiveInt(ch)) {
      throw new Error(`Invalid chapter number in targetChapters: ${String(ch)}`)
    }
    unique.add(ch)
  }
  const sorted = [...unique].sort((a, b) => a - b)
  if (sorted.length === 0) {
    throw new Error("RemasterCampaign requires at least one valid target chapter.")
  }
  return sorted
}

function normalizeQuota(raw: number | undefined, fallback: number): number {
  if (raw === undefined) return fallback
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new Error(`Invalid quotaPerChapter: ${String(raw)}`)
  }
  const rounded = Math.floor(raw)
  if (rounded < MIN_CAMPAIGN_QUOTA || rounded > MAX_CAMPAIGN_QUOTA) {
    throw new Error(`quotaPerChapter must be within [${MIN_CAMPAIGN_QUOTA}, ${MAX_CAMPAIGN_QUOTA}], got ${rounded}`)
  }
  return rounded
}

function normalizeLockedFacts(raw: readonly LockedDownstreamFact[]): LockedDownstreamFact[] {
  const dedup = new Map<string, LockedDownstreamFact>()
  for (const item of raw) {
    const factId = item.factId.trim()
    const anchorText = item.anchorText.trim()
    if (!factId || !anchorText) continue
    const refs = [...new Set(item.referencedByChapters.filter((ch) => isPositiveInt(ch)))].sort((a, b) => a - b)
    const normalized: LockedDownstreamFact = {
      factId,
      referencedByChapters: refs,
      anchorText,
      ...(isPositiveInt(item.sourceChapter) ? { sourceChapter: item.sourceChapter } : {}),
      ...(item.subject?.trim() ? { subject: item.subject.trim() } : {}),
      ...(item.predicate?.trim() ? { predicate: item.predicate.trim() } : {}),
    }
    dedup.set(factId, normalized)
  }
  return [...dedup.values()]
}

function normalizeLockedForeshadowings(
  raw: readonly LockedResolvedForeshadowing[],
): LockedResolvedForeshadowing[] {
  const dedup = new Map<string, LockedResolvedForeshadowing>()
  for (const item of raw) {
    const foreshadowingId = item.foreshadowingId.trim()
    const name = item.name.trim()
    if (!foreshadowingId || !name || !isPositiveInt(item.resolvedChapter)) continue
    dedup.set(foreshadowingId, {
      foreshadowingId,
      name,
      resolvedChapter: item.resolvedChapter,
    })
  }
  return [...dedup.values()]
}

function parseNumberStringRecord(raw: unknown): Record<number, string> {
  if (!isRecord(raw)) return {}
  const out: Record<number, string> = {}
  for (const [key, val] of Object.entries(raw)) {
    const ch = Number(key)
    if (isPositiveInt(ch) && typeof val === "string" && val.trim().length > 0) {
      out[ch] = val.trim()
    }
  }
  return out
}

function parseStatusRecord(raw: unknown, targetChapters: readonly number[]): Record<number, RemasterChapterStatus> {
  const out: Record<number, RemasterChapterStatus> = {}
  const rawRecord = isRecord(raw) ? raw : {}
  for (const ch of targetChapters) {
    const candidate = rawRecord[String(ch)]
    out[ch] = isRemasterChapterStatus(candidate) ? candidate : "pending"
  }
  return out
}

function parseLockedFactsFromJson(raw: unknown): LockedDownstreamFact[] {
  if (!Array.isArray(raw)) return []
  const items: LockedDownstreamFact[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const factId = typeof entry.factId === "string" ? entry.factId : ""
    const anchorText = typeof entry.anchorText === "string" ? entry.anchorText : ""
    const refs = Array.isArray(entry.referencedByChapters)
      ? entry.referencedByChapters.filter((n): n is number => isPositiveInt(n))
      : []
    items.push({
      factId,
      anchorText,
      referencedByChapters: refs,
      ...(isPositiveInt(entry.sourceChapter) ? { sourceChapter: entry.sourceChapter } : {}),
      ...(typeof entry.subject === "string" ? { subject: entry.subject } : {}),
      ...(typeof entry.predicate === "string" ? { predicate: entry.predicate } : {}),
    })
  }
  return normalizeLockedFacts(items)
}

function parseLockedForeshadowingsFromJson(raw: unknown): LockedResolvedForeshadowing[] {
  if (!Array.isArray(raw)) return []
  const items: LockedResolvedForeshadowing[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const foreshadowingId = typeof entry.foreshadowingId === "string" ? entry.foreshadowingId : ""
    const name = typeof entry.name === "string" ? entry.name : ""
    const resolvedChapter = isPositiveInt(entry.resolvedChapter) ? entry.resolvedChapter : 0
    items.push({ foreshadowingId, name, resolvedChapter })
  }
  return normalizeLockedForeshadowings(items)
}

function parseCampaignRecord(key: string, raw: unknown): RemasterCampaign {
  if (!isRecord(raw)) {
    throw new Error(`Invalid campaign entry "${key}" in ${REMASTER_CAMPAIGNS_REL_PATH}`)
  }
  const campaignId = typeof raw.campaignId === "string" ? normalizeCampaignId(raw.campaignId) : normalizeCampaignId(key)
  const rawTargets = Array.isArray(raw.targetChapters)
    ? raw.targetChapters.filter((n): n is number => isPositiveInt(n))
    : []
  const targetChapters = normalizeTargetChapters(rawTargets)
  const quotaPerChapter = typeof raw.quotaPerChapter === "number"
    ? normalizeQuota(raw.quotaPerChapter, DEFAULT_REMASTER_QUOTA_PER_CHAPTER)
    : DEFAULT_REMASTER_QUOTA_PER_CHAPTER
  const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : ""
  const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : createdAt
  return {
    campaignId,
    ...(typeof raw.name === "string" && raw.name.trim() ? { name: raw.name.trim() } : {}),
    targetChapters,
    quotaPerChapter,
    baselineSha256ByChapter: parseNumberStringRecord(raw.baselineSha256ByChapter),
    lockedDownstreamFacts: parseLockedFactsFromJson(raw.lockedDownstreamFacts),
    lockedResolvedForeshadowings: parseLockedForeshadowingsFromJson(raw.lockedResolvedForeshadowings),
    statusByChapter: parseStatusRecord(raw.statusByChapter, targetChapters),
    createdAt,
    updatedAt,
  }
}

function parseStoreJson(raw: string): RemasterCampaignStore {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`Malformed JSON in ${REMASTER_CAMPAIGNS_REL_PATH}: ${toErrorMessage(err)}`)
  }
  if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !isRecord(parsed.campaigns)) {
    throw new Error(`Invalid schema in ${REMASTER_CAMPAIGNS_REL_PATH}: expected { schemaVersion: 1, campaigns: Record }`)
  }
  const campaigns: Record<string, RemasterCampaign> = {}
  for (const [key, entry] of Object.entries(parsed.campaigns)) {
    const campaign = parseCampaignRecord(key, entry)
    campaigns[campaign.campaignId] = campaign
  }
  return { schemaVersion: 1, campaigns }
}

async function readStoreUnlocked(
  projectPath: string,
  deps?: RemasterCampaignFsDeps,
): Promise<RemasterCampaignStore> {
  const path = campaignStorePath(projectPath)
  const existsFn = deps?.fileExists ?? fileExists
  const reader = deps?.readFile ?? readFile
  if (!(await existsFn(path))) {
    return { schemaVersion: 1, campaigns: {} }
  }
  let raw: string
  try {
    raw = await reader(path)
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return { schemaVersion: 1, campaigns: {} }
    }
    throw err
  }
  return parseStoreJson(raw)
}

async function writeStoreUnlocked(
  projectPath: string,
  store: RemasterCampaignStore,
  deps?: RemasterCampaignFsDeps,
): Promise<void> {
  const root = normalizeProjectRoot(projectPath)
  const mkdir = deps?.createDirectory ?? createDirectory
  const writer = deps?.writeFileAtomic ?? writeFileAtomic
  await mkdir(`${root}/.novel`)
  await writer(campaignStorePath(projectPath), `${JSON.stringify(store, null, 2)}\n`)
}

/** 加载项目级精修战役存储（缺失时返回空 schemaVersion: 1 容器；损坏 JSON 显式抛错）。 */
export async function loadRemasterCampaignStore(
  projectPath: string,
  deps?: RemasterCampaignFsDeps,
): Promise<RemasterCampaignStore> {
  return readStoreUnlocked(projectPath, deps)
}

/** 按 `campaignId` 加载单个精修战役，不存在时返回 `null`。 */
export async function loadRemasterCampaign(
  projectPath: string,
  campaignId: string,
  deps?: RemasterCampaignFsDeps,
): Promise<RemasterCampaign | null> {
  const normalizedId = normalizeCampaignId(campaignId)
  const store = await readStoreUnlocked(projectPath, deps)
  return store.campaigns[normalizedId] ?? null
}

/** 创建或更新精修战役（原子写盘 + 项目级互斥锁），支持跨卷离散非连续章号自动去重升序。 */
export async function upsertRemasterCampaign(
  projectPath: string,
  input: UpsertRemasterCampaignInput,
  deps?: RemasterCampaignFsDeps,
): Promise<RemasterCampaign> {
  const pp = normalizeProjectRoot(projectPath)
  const campaignId = normalizeCampaignId(input.campaignId)
  const targetChapters = normalizeTargetChapters(input.targetChapters)
  const nowIso = deps?.now ? deps.now() : new Date().toISOString()

  return withProjectLock(`remaster-campaign:${pp}`, async () => {
    const store = await readStoreUnlocked(pp, deps)
    const existing = store.campaigns[campaignId]
    const quotaPerChapter = normalizeQuota(
      input.quotaPerChapter,
      existing?.quotaPerChapter ?? DEFAULT_REMASTER_QUOTA_PER_CHAPTER,
    )

    const mergedBaselines: Record<number, string> = {
      ...(existing?.baselineSha256ByChapter ?? {}),
    }
    if (input.baselineSha256ByChapter) {
      for (const [key, sha] of Object.entries(input.baselineSha256ByChapter)) {
        const ch = Number(key)
        if (isPositiveInt(ch) && typeof sha === "string" && sha.trim().length > 0) {
          mergedBaselines[ch] = sha.trim()
        }
      }
    }

    const statusByChapter: Record<number, RemasterChapterStatus> = {}
    for (const ch of targetChapters) {
      const incomingStatus = input.statusByChapter?.[ch]
      const previousStatus = existing?.statusByChapter[ch]
      statusByChapter[ch] = incomingStatus !== undefined && isRemasterChapterStatus(incomingStatus)
        ? incomingStatus
        : previousStatus ?? "pending"
    }

    const nextName = input.name !== undefined
      ? (input.name.trim() || undefined)
      : existing?.name

    const campaign: RemasterCampaign = {
      campaignId,
      ...(nextName ? { name: nextName } : {}),
      targetChapters,
      quotaPerChapter,
      baselineSha256ByChapter: mergedBaselines,
      lockedDownstreamFacts: input.lockedDownstreamFacts !== undefined
        ? normalizeLockedFacts(input.lockedDownstreamFacts)
        : (existing?.lockedDownstreamFacts ?? []),
      lockedResolvedForeshadowings: input.lockedResolvedForeshadowings !== undefined
        ? normalizeLockedForeshadowings(input.lockedResolvedForeshadowings)
        : (existing?.lockedResolvedForeshadowings ?? []),
      statusByChapter,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    }

    store.campaigns[campaignId] = campaign
    await writeStoreUnlocked(pp, store, deps)
    return campaign
  })
}

/** 推进精修战役中单个目标章节的状态（原子写盘 + 项目级互斥锁）。 */
export async function advanceRemasterChapterStatus(
  projectPath: string,
  input: AdvanceRemasterChapterInput,
  deps?: RemasterCampaignFsDeps,
): Promise<RemasterCampaign> {
  const pp = normalizeProjectRoot(projectPath)
  const campaignId = normalizeCampaignId(input.campaignId)
  if (!isPositiveInt(input.chapterNumber)) {
    throw new Error(`Invalid chapterNumber: ${String(input.chapterNumber)}`)
  }
  if (!isRemasterChapterStatus(input.status)) {
    throw new Error(`Invalid remaster chapter status: ${String(input.status)}`)
  }
  const nowIso = deps?.now ? deps.now() : new Date().toISOString()

  return withProjectLock(`remaster-campaign:${pp}`, async () => {
    const store = await readStoreUnlocked(pp, deps)
    const campaign = store.campaigns[campaignId]
    if (!campaign) {
      throw new Error(`Remaster campaign "${campaignId}" not found.`)
    }
    if (!campaign.targetChapters.includes(input.chapterNumber)) {
      throw new Error(`Chapter ${input.chapterNumber} is not in campaign "${campaignId}" targetChapters.`)
    }
    const nextBaselines = { ...campaign.baselineSha256ByChapter }
    if (input.baselineSha256 && input.baselineSha256.trim().length > 0) {
      nextBaselines[input.chapterNumber] = input.baselineSha256.trim()
    }
    const updated: RemasterCampaign = {
      ...campaign,
      baselineSha256ByChapter: nextBaselines,
      statusByChapter: {
        ...campaign.statusByChapter,
        [input.chapterNumber]: input.status,
      },
      updatedAt: nowIso,
    }
    store.campaigns[campaignId] = updated
    await writeStoreUnlocked(pp, store, deps)
    return updated
  })
}

function statusGroupRank(status: RemasterChapterStatus): number {
  if (status === "in_progress" || status === "pending" || status === "blocked") return 0
  if (status === "verified") return 1
  return 2
}

function statusSubRank(status: RemasterChapterStatus): number {
  if (status === "in_progress") return 0
  if (status === "pending") return 1
  return 2
}

function compareQueueItems(a: RemasterQueueItem, b: RemasterQueueItem): number {
  const groupDiff = statusGroupRank(a.status) - statusGroupRank(b.status)
  if (groupDiff !== 0) return groupDiff

  const aScore = a.score
  const bScore = b.score
  if (aScore !== null && bScore !== null) {
    if (aScore !== bScore) return aScore - bScore
  } else if (aScore !== null || bScore !== null) {
    return aScore !== null ? -1 : 1
  }

  const subDiff = statusSubRank(a.status) - statusSubRank(b.status)
  if (subDiff !== 0) return subDiff
  if (a.chapterNumber !== b.chapterNumber) return a.chapterNumber - b.chapterNumber
  return a.campaignId.localeCompare(b.campaignId)
}

/** 查询精修待修队列：按「待修优先 + 低分优先 + 进度状态 + 章号升序」排序返回。 */
export async function queryRemasterQueue(
  projectPath: string,
  options: QueryRemasterQueueOptions = {},
  deps?: RemasterCampaignFsDeps,
): Promise<RemasterQueueResult> {
  const store = await readStoreUnlocked(projectPath, deps)
  const selectedCampaigns: RemasterCampaign[] = []
  if (options.campaignId !== undefined) {
    const normalizedId = normalizeCampaignId(options.campaignId)
    const found = store.campaigns[normalizedId]
    if (found) selectedCampaigns.push(found)
  } else {
    selectedCampaigns.push(
      ...Object.values(store.campaigns).sort((a, b) => a.campaignId.localeCompare(b.campaignId)),
    )
  }

  const counts: Record<RemasterChapterStatus, number> = {
    pending: 0,
    in_progress: 0,
    verified: 0,
    completed: 0,
    blocked: 0,
  }
  const allItems: RemasterQueueItem[] = []
  let totalTargetChapters = 0
  let remainingCount = 0

  for (const campaign of selectedCampaigns) {
    totalTargetChapters += campaign.targetChapters.length
    for (const ch of campaign.targetChapters) {
      const status = campaign.statusByChapter[ch] ?? "pending"
      counts[status] += 1
      if (status !== "completed") remainingCount += 1
      if (status === "completed" && options.includeCompleted !== true) continue

      const rawScore = options.scoresByChapter?.[ch]
      const score = typeof rawScore === "number" && Number.isFinite(rawScore) ? rawScore : null
      const lockedFactCount = campaign.lockedDownstreamFacts.filter(
        (fact) =>
          (fact.sourceChapter === undefined || fact.sourceChapter === ch)
          && fact.referencedByChapters.some((refCh) => refCh > ch),
      ).length

      allItems.push({
        campaignId: campaign.campaignId,
        ...(campaign.name ? { campaignName: campaign.name } : {}),
        chapterNumber: ch,
        status,
        quotaPerChapter: campaign.quotaPerChapter,
        score,
        baselineSha256: campaign.baselineSha256ByChapter[ch] ?? null,
        lockedFactCount,
      })
    }
  }

  allItems.sort(compareQueueItems)
  const limitedItems =
    typeof options.limit === "number" && Number.isInteger(options.limit) && options.limit >= 0
      ? allItems.slice(0, options.limit)
      : allItems

  return {
    campaigns: selectedCampaigns,
    items: limitedItems,
    counts,
    totalTargetChapters,
    remainingCount,
  }
}

function normalizeForMatch(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase()
}

function evaluateDownstreamFactsGate(
  chapterNumber: number,
  content: string,
  campaign: RemasterCampaign,
  snapshotCandidate?: RemasterSnapshotCandidate,
): { checkedCount: number; violations: RemasterGateViolation[] } {
  const corpusParts = [content, ...(snapshotCandidate?.factTexts ?? [])]
  const normalizedCorpus = normalizeForMatch(corpusParts.join("\n"))
  const violations: RemasterGateViolation[] = []
  let checkedCount = 0

  for (const fact of campaign.lockedDownstreamFacts) {
    if (fact.sourceChapter !== undefined && fact.sourceChapter !== chapterNumber) continue
    const downstreamRefs = fact.referencedByChapters.filter((refCh) => refCh > chapterNumber)
    if (downstreamRefs.length === 0) continue

    checkedCount += 1
    const needle = normalizeForMatch(fact.anchorText)
    if (needle.length > 0 && !normalizedCorpus.includes(needle)) {
      violations.push({
        gate: "downstream_facts",
        errorCode: "DOWNSTREAM_FACT_ANCHOR_MISSING",
        chapterNumber,
        refId: fact.factId,
        referencedByChapters: downstreamRefs,
        message: `下游章节（${downstreamRefs.map((c) => `第${c}章`).join("、")}）引用的锁定事实锚点「${fact.anchorText}」(${fact.factId})在新正文与快照中缺失`,
      })
    }
  }

  return { checkedCount, violations }
}

function matchesLockedForeshadowing(
  locked: LockedResolvedForeshadowing,
  id: string | undefined,
  name: string,
): boolean {
  if (id && id.trim() === locked.foreshadowingId) return true
  const normLocked = normalizeForMatch(locked.name)
  const normName = normalizeForMatch(name)
  return normLocked.length > 0 && normName.length > 0 && (normName === normLocked || normName.includes(normLocked))
}

function hasInlineForeshadowingRevival(content: string, locked: LockedResolvedForeshadowing): boolean {
  const normName = normalizeForMatch(locked.name)
  const normId = normalizeForMatch(locked.foreshadowingId)
  const lines = content.split(/\r?\n/)
  for (const line of lines) {
    const normLine = normalizeForMatch(line)
    const mentionsTarget = (normName.length > 0 && normLine.includes(normName))
      || (normId.length > 0 && normLine.includes(normId))
    if (!mentionsTarget) continue
    if (RESOLVED_TEXT_MARKER_RE.test(line)) continue
    const hasExplicitStatusMarker =
      /(?:状态|伏笔|status)\s*[:：=]\s*(?:planted|active|open|advanced|reopened|埋设|新埋|未回收|活跃|重新开启)/i.test(line)
      || /(?:重新埋设|复活伏笔|伏笔复活)/i.test(line)
    if (hasExplicitStatusMarker) return true
  }
  return false
}

function evaluateResolvedForeshadowingsGate(
  chapterNumber: number,
  content: string,
  campaign: RemasterCampaign,
  snapshotCandidate?: RemasterSnapshotCandidate,
): { checkedCount: number; violations: RemasterGateViolation[] } {
  const violations: RemasterGateViolation[] = []
  const flaggedIds = new Set<string>()
  const lockedList = campaign.lockedResolvedForeshadowings

  for (const locked of lockedList) {
    // 1) 结构化伏笔状态检查
    for (const candidate of snapshotCandidate?.foreshadowings ?? []) {
      if (!matchesLockedForeshadowing(locked, candidate.id, candidate.name)) continue
      const normalizedStatus = candidate.status.trim().toLowerCase()
      if (REVIVAL_STATUS_SET.has(normalizedStatus)) {
        flaggedIds.add(locked.foreshadowingId)
        violations.push({
          gate: "resolved_foreshadowings",
          errorCode: "RESOLVED_FORESHADOWING_RESURRECTED",
          chapterNumber,
          refId: locked.foreshadowingId,
          message: `禁止复活已在第${locked.resolvedChapter}章结案的伏笔「${locked.name}」(${locked.foreshadowingId})：检测到状态被重新标为 "${candidate.status}"`,
        })
        break
      }
    }
    if (flaggedIds.has(locked.foreshadowingId)) continue

    // 2) 快照伏笔变更文本检查
    const normName = normalizeForMatch(locked.name)
    const normId = normalizeForMatch(locked.foreshadowingId)
    for (const changeLine of snapshotCandidate?.foreshadowingChanges ?? []) {
      const normLine = normalizeForMatch(changeLine)
      const mentions = (normName.length > 0 && normLine.includes(normName))
        || (normId.length > 0 && normLine.includes(normId))
      if (!mentions) continue
      if (REVIVAL_TEXT_MARKER_RE.test(changeLine) && !RESOLVED_TEXT_MARKER_RE.test(changeLine)) {
        flaggedIds.add(locked.foreshadowingId)
        violations.push({
          gate: "resolved_foreshadowings",
          errorCode: "RESOLVED_FORESHADOWING_RESURRECTED",
          chapterNumber,
          refId: locked.foreshadowingId,
          message: `禁止复活已在第${locked.resolvedChapter}章结案的伏笔「${locked.name}」(${locked.foreshadowingId})：快照伏笔变更触发复活信号 "${changeLine.trim()}"`,
        })
        break
      }
    }
    if (flaggedIds.has(locked.foreshadowingId)) continue

    // 3) 正文显式状态标记检查
    if (hasInlineForeshadowingRevival(content, locked)) {
      flaggedIds.add(locked.foreshadowingId)
      violations.push({
        gate: "resolved_foreshadowings",
        errorCode: "RESOLVED_FORESHADOWING_RESURRECTED",
        chapterNumber,
        refId: locked.foreshadowingId,
        message: `禁止复活已在第${locked.resolvedChapter}章结案的伏笔「${locked.name}」(${locked.foreshadowingId})：正文中检测到显式复活/重新埋设标记`,
      })
    }
  }

  return { checkedCount: lockedList.length, violations }
}

async function scanChapterFilesForDuplicates(
  projectPath: string,
  chapterDirs: readonly string[] | undefined,
  deps?: RemasterCampaignFsDeps,
): Promise<{ scannedFileCount: number; duplicateChapters: Record<number, string[]> }> {
  const pp = normalizeProjectRoot(projectPath)
  const listDir = deps?.listDirectory ?? listDirectory
  const dirsToScan = chapterDirs && chapterDirs.length > 0
    ? [...new Set(chapterDirs.map((dir) => normalizeProjectRoot(dir)))]
    : [`${pp}/QM/chapters`, `${pp}/wiki/chapters`]

  const seenPaths = new Set<string>()
  const filesByChapter = new Map<number, string[]>()
  let scannedFileCount = 0

  for (const dir of dirsToScan) {
    let nodes: FileNode[]
    try {
      nodes = await listDir(dir)
    } catch (err) {
      if (isFileNotFoundError(err)) continue
      throw err
    }
    const mdFiles = flattenMdFilesBase(nodes)
    for (const file of mdFiles) {
      const normalizedFilePath = normalizePath(file.path)
      if (seenPaths.has(normalizedFilePath)) continue
      seenPaths.add(normalizedFilePath)
      scannedFileCount += 1

      const ch = extractChapterNumber(file.name)
      if (ch === null) continue
      const bucket = filesByChapter.get(ch) ?? []
      bucket.push(normalizedFilePath)
      filesByChapter.set(ch, bucket)
    }
  }

  const duplicateChapters: Record<number, string[]> = {}
  for (const [ch, paths] of [...filesByChapter.entries()].sort((a, b) => a[0] - b[0])) {
    if (paths.length > 1) {
      duplicateChapters[ch] = [...paths].sort()
    }
  }
  return { scannedFileCount, duplicateChapters }
}

/**
 * `remasterMode` 提交前置三闸硬校验（供 `draft.accept` / `chapter.commit_bundle` 挂载）：
 * 1. 下游 `facts` 引用锚点防静默删失；
 * 2. 禁止复活已 `resolved` 伏笔；
 * 3. 目录唯一章号归一校验（任一同章号多份 `.md` 立即返回 `DUPLICATE_CHAPTER_FILE_CONFLICT` 阻断）。
 */
export async function evaluateRemasterCommitGates(
  input: EvaluateRemasterCommitGatesInput,
  deps?: RemasterCampaignFsDeps,
): Promise<RemasterCommitGatesResult> {
  if (!isPositiveInt(input.chapterNumber)) {
    throw new Error(`Invalid chapterNumber: ${String(input.chapterNumber)}`)
  }
  let resolvedCampaign: RemasterCampaign | null = input.campaign ?? null
  if (!resolvedCampaign && input.campaignId !== undefined) {
    resolvedCampaign = await loadRemasterCampaign(input.projectPath, input.campaignId, deps)
  }

  const duplicateScan = await scanChapterFilesForDuplicates(input.projectPath, input.chapterDirs, deps)
  const violations: RemasterGateViolation[] = []

  let downstreamChecked = 0
  let downstreamViolationCount = 0
  let foreshadowChecked = 0
  let foreshadowViolationCount = 0

  if (!resolvedCampaign && input.campaignId !== undefined) {
    violations.push({
      gate: "campaign",
      errorCode: "CAMPAIGN_NOT_FOUND",
      chapterNumber: input.chapterNumber,
      refId: input.campaignId,
      message: `未找到精修战役 "${input.campaignId}"`,
    })
  } else if (resolvedCampaign) {
    const factsRes = evaluateDownstreamFactsGate(
      input.chapterNumber,
      input.content,
      resolvedCampaign,
      input.snapshotCandidate,
    )
    downstreamChecked = factsRes.checkedCount
    downstreamViolationCount = factsRes.violations.length
    violations.push(...factsRes.violations)

    const foreshadowRes = evaluateResolvedForeshadowingsGate(
      input.chapterNumber,
      input.content,
      resolvedCampaign,
      input.snapshotCandidate,
    )
    foreshadowChecked = foreshadowRes.checkedCount
    foreshadowViolationCount = foreshadowRes.violations.length
    violations.push(...foreshadowRes.violations)
  }

  const duplicateEntries = Object.entries(duplicateScan.duplicateChapters)
  for (const [chKey, paths] of duplicateEntries) {
    const conflictChapter = Number(chKey)
    violations.push({
      gate: "unique_chapter_file",
      errorCode: "DUPLICATE_CHAPTER_FILE_CONFLICT",
      chapterNumber: conflictChapter,
      conflictingPaths: paths,
      message: `章节目录存在章号分裂冲突：第${conflictChapter}章命中 ${paths.length} 份文件（${paths.join(", ")}）`,
    })
  }

  const hasDuplicateConflict = duplicateEntries.length > 0
  const blockingErrorCodes = [...new Set(violations.map((v) => v.errorCode))]

  return {
    passed: violations.length === 0,
    chapterNumber: input.chapterNumber,
    campaignId: resolvedCampaign?.campaignId ?? input.campaignId ?? null,
    blockingErrorCodes,
    violations,
    gates: {
      downstreamFacts: {
        passed: downstreamViolationCount === 0,
        checkedCount: downstreamChecked,
        violationCount: downstreamViolationCount,
      },
      resolvedForeshadowings: {
        passed: foreshadowViolationCount === 0,
        checkedCount: foreshadowChecked,
        violationCount: foreshadowViolationCount,
      },
      uniqueChapterFile: {
        passed: !hasDuplicateConflict,
        scannedFileCount: duplicateScan.scannedFileCount,
        duplicateChapters: duplicateScan.duplicateChapters,
        errorCode: hasDuplicateConflict ? "DUPLICATE_CHAPTER_FILE_CONFLICT" : null,
      },
    },
  }
}
