// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * retcon-workflow.ts — 跨章历史设定修改（Retcon）波及追踪与半自动补丁工作流（Issue #214.3，零 LLM 确定性引擎）。
 *
 * 纪律与安全边界：
 * 1. 持久化 `.novel/retcon-plans.json`（`withProjectLock` + `writeFileAtomic` + DI，损坏 JSON fail-closed 抛错）；
 * 2. 结合 `.novel/entity-aliases.json` 双向展开实体别称，在全书章节检索精确 1-based 行号与上下文片段，
 *    按章生成待修工单（`RetconTicket[]`，携带 `expectedSha256` 乐观锁指纹）；
 * 3. `compileRetconPatchDispatchPlan` 生成兼容 `draft.patch` 的分片补丁派发计划（单片 <= 25 edits，含 SHA-256 漂移校验）；
 * 4. `resolveRetconTicket` 更新单工单状态（`pending | patched | verified | dismissed`）；
 *    当计划下全部非 dismissed 工单均为 `verified`（且至少存在 1 条 verified 工单）时，
 *    仅返回可供上层按 Draft-first 通道触发 `canon.write(supersede_edges)` 的结构化待提交载荷，绝不越权直写 Canon。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
import { loadEntityAliases, type EntityAliasStore } from "../canon/entity-alias-store"
import type {
  CanonSupersedeRequestInput,
  PreWriteCandidateNewEdge,
} from "../canon/canon-dual-write-types"
import { discoverProjectChapterFiles, type DiscoveredChapterFile } from "../planning/chapter-dir-discovery"
import { extractChapterNumber } from "../chapter/chapter-utils"

const RETCON_PLANS_FILE = ".novel/retcon-plans.json"
const RETCON_PLANS_SCHEMA_VERSION = 1
/** 与 `draft.patch` 的单次编辑上限（25）严格对齐。 */
const MAX_RETCON_PATCH_EDITS = 25

export type RetconTicketStatus = "pending" | "patched" | "verified" | "dismissed"
export type RetconPlanStatus = "open" | "ready_for_canon_supersede" | "completed"

export interface RetconLineHit {
  lineNumber: number
  matchedTerm: string
  lineText: string
  contextSnippet: string
}

export interface RetconTicket {
  ticketId: string
  chapterNumber: number
  filePath: string
  expectedSha256: string
  matchedTerms: string[]
  hits: RetconLineHit[]
  status: RetconTicketStatus
  resolutionNote?: string
  updatedAt: string
}

export interface RetconCanonSupersedeMeta {
  oldEdgeIds: string[]
  capChapter: number
  newEdges?: PreWriteCandidateNewEdge[]
  causedBy?: string
}

export interface RetconPlan {
  planId: string
  title: string
  targetEntity: string
  expandedTerms: string[]
  oldFact: string
  newFact: string
  replacementMap?: Record<string, string>
  canonSupersedeMeta?: RetconCanonSupersedeMeta
  tickets: RetconTicket[]
  status: RetconPlanStatus
  createdAt: string
  updatedAt: string
}

export interface RetconPlansStore {
  schemaVersion: 1
  plans: RetconPlan[]
  updatedAt: string
}

export interface RetconChapterSource {
  chapterNumber: number
  filePath: string
  content: string
}

export interface RetconWorkflowIoDeps {
  readFile?: (path: string) => Promise<string>
  writeFileAtomic?: (path: string, contents: string) => Promise<void>
  createDirectory?: (path: string) => Promise<void>
  loadEntityAliases?: (projectPath: string) => Promise<EntityAliasStore>
  loadChapterSources?: (projectPath: string) => Promise<RetconChapterSource[]>
  discoverChapterFiles?: (projectPath: string, logScope: string) => Promise<DiscoveredChapterFile[]>
  sha256?: (content: string) => Promise<string>
  now?: () => string
}

export interface CreateRetconPlanInput {
  planId?: string
  title: string
  targetEntity: string
  extraTerms?: readonly string[]
  oldFact: string
  newFact: string
  replacementMap?: Readonly<Record<string, string>>
  canonSupersedeMeta?: RetconCanonSupersedeMeta
  /** 可选直接传入章节列表；省略时通过 `loadChapterSources` 扫描全书。 */
  chapters?: readonly RetconChapterSource[]
  /** 可选直接传入别称表；省略时从 `.novel/entity-aliases.json` 加载。 */
  aliasStore?: EntityAliasStore
  /** 上下文片段前后保留行数，默认 1。 */
  contextRadiusLines?: number
}

export interface RetconPatchEdit {
  find: string
  replace: string
}

export interface RetconPatchChunk {
  ticketId: string
  chapterNumber: number
  filePath: string
  chunkIndex: number
  totalChunks: number
  expectedSha256: string
  edits: RetconPatchEdit[]
}

export interface RetconPatchManualItem {
  ticketId: string
  chapterNumber: number
  filePath: string
  reason: string
  lineNumbers: number[]
}

export interface RetconPatchDispatchPlan {
  planId: string
  chunks: RetconPatchChunk[]
  manualGuidance: RetconPatchManualItem[]
  staleTickets: string[]
  readyTicketCount: number
}

export interface ResolveRetconTicketInput {
  planId: string
  ticketId: string
  status: RetconTicketStatus
  resolutionNote?: string
  /** 若章节已重新落盘，可传入最新正文 SHA-256 同步工单指纹。 */
  updatedSha256?: string
}

export interface CanonSupersedePendingPayload {
  action: "canon.write"
  operation: "supersede_edges"
  draftFirstOnly: true
  planId: string
  verifiedTicketIds: string[]
  request: CanonSupersedeRequestInput
}

export interface ResolveRetconTicketResult {
  plan: RetconPlan
  ticket: RetconTicket
  readyForCanonSupersede: boolean
  canonSupersedePayload: CanonSupersedePendingPayload | null
}

interface ResolvedRetconIoDeps {
  readFile: (path: string) => Promise<string>
  writeFileAtomic: (path: string, contents: string) => Promise<void>
  createDirectory: (path: string) => Promise<void>
  loadEntityAliases: (projectPath: string) => Promise<EntityAliasStore>
  loadChapterSources: (projectPath: string) => Promise<RetconChapterSource[]>
  sha256: (content: string) => Promise<string>
  now: () => string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isValidTicketStatus(value: unknown): value is RetconTicketStatus {
  return value === "pending" || value === "patched" || value === "verified" || value === "dismissed"
}

function isValidPlanStatus(value: unknown): value is RetconPlanStatus {
  return value === "open" || value === "ready_for_canon_supersede" || value === "completed"
}

function retconPlansPath(projectPath: string): string {
  return `${normalizePath(projectPath).replace(/\/+$/, "")}/${RETCON_PLANS_FILE}`
}

async function defaultLoadChapterSources(
  projectPath: string,
  discoverFn: (projectPath: string, logScope: string) => Promise<DiscoveredChapterFile[]>,
  readFileFn: (path: string) => Promise<string>,
): Promise<RetconChapterSource[]> {
  const discovered = await discoverFn(projectPath, "retcon-workflow")
  const sources: RetconChapterSource[] = []
  let fallbackIndex = 1
  for (const file of discovered) {
    const content = await readFileFn(file.path)
    const chapterNumber =
      file.byName ?? extractChapterNumber(file.name.replace(/\.md$/i, "")) ?? fallbackIndex
    fallbackIndex = Math.max(fallbackIndex, chapterNumber) + 1
    sources.push({
      chapterNumber,
      filePath: normalizePath(file.path),
      content,
    })
  }
  return sources.sort((a, b) => a.chapterNumber - b.chapterNumber || a.filePath.localeCompare(b.filePath))
}

function resolveIoDeps(deps?: RetconWorkflowIoDeps): ResolvedRetconIoDeps {
  const readFileFn = deps?.readFile ?? readFile
  const discoverFn = deps?.discoverChapterFiles ?? discoverProjectChapterFiles
  return {
    readFile: readFileFn,
    writeFileAtomic: deps?.writeFileAtomic ?? writeFileAtomic,
    createDirectory: deps?.createDirectory ?? createDirectory,
    loadEntityAliases: deps?.loadEntityAliases ?? loadEntityAliases,
    loadChapterSources:
      deps?.loadChapterSources
      ?? ((projectPath) => defaultLoadChapterSources(projectPath, discoverFn, readFileFn)),
    sha256: deps?.sha256 ?? computeCheckpointDigest,
    now: deps?.now ?? (() => new Date().toISOString()),
  }
}

function emptyRetconPlansStore(): RetconPlansStore {
  return {
    schemaVersion: RETCON_PLANS_SCHEMA_VERSION,
    plans: [],
    updatedAt: "",
  }
}

/**
 * 结合 `.novel/entity-aliases.json` 双向展开目标实体与全部别称（长词优先排序，减少子串遮蔽）。
 */
export function expandRetconTermsWithAliases(
  targetEntity: string,
  aliasStore?: EntityAliasStore | null,
  extraTerms?: readonly string[],
): string[] {
  const seedTerms = new Set<string>()
  const primary = targetEntity.trim()
  if (primary) seedTerms.add(primary)
  if (extraTerms) {
    for (const term of extraTerms) {
      const trimmed = term.trim()
      if (trimmed) seedTerms.add(trimmed)
    }
  }

  const expanded = new Set<string>(seedTerms)
  const aliasesMap = aliasStore?.aliases ?? {}

  for (const [rawCanonical, rawAliasList] of Object.entries(aliasesMap)) {
    const canonical = rawCanonical.trim()
    const aliasList = Array.isArray(rawAliasList)
      ? rawAliasList.map((a) => a.trim()).filter((a) => a.length > 0)
      : []
    const group = new Set<string>()
    if (canonical) group.add(canonical)
    for (const alias of aliasList) group.add(alias)

    let matchedGroup = false
    for (const seed of seedTerms) {
      if (group.has(seed)) {
        matchedGroup = true
        break
      }
    }
    if (matchedGroup) {
      for (const member of group) expanded.add(member)
    }
  }

  return Array.from(expanded).sort((a, b) => {
    if (b.length !== a.length) return b.length - a.length
    return a < b ? -1 : a > b ? 1 : 0
  })
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim())
    }
  }
  return out
}

function normalizeLineHit(raw: unknown): RetconLineHit | null {
  if (!isPlainRecord(raw)) return null
  if (
    typeof raw.lineNumber !== "number"
    || !Number.isFinite(raw.lineNumber)
    || raw.lineNumber < 1
    || typeof raw.matchedTerm !== "string"
    || typeof raw.lineText !== "string"
    || typeof raw.contextSnippet !== "string"
  ) {
    return null
  }
  return {
    lineNumber: Math.floor(raw.lineNumber),
    matchedTerm: raw.matchedTerm,
    lineText: raw.lineText,
    contextSnippet: raw.contextSnippet,
  }
}

function normalizeTicket(raw: unknown): RetconTicket | null {
  if (!isPlainRecord(raw)) return null
  if (
    typeof raw.ticketId !== "string"
    || !raw.ticketId.trim()
    || typeof raw.chapterNumber !== "number"
    || !Number.isFinite(raw.chapterNumber)
    || typeof raw.filePath !== "string"
    || !raw.filePath.trim()
    || typeof raw.expectedSha256 !== "string"
    || !raw.expectedSha256.trim()
  ) {
    return null
  }
  const hits: RetconLineHit[] = []
  if (Array.isArray(raw.hits)) {
    for (const hitRaw of raw.hits) {
      const hit = normalizeLineHit(hitRaw)
      if (hit) hits.push(hit)
    }
  }
  const status: RetconTicketStatus = isValidTicketStatus(raw.status) ? raw.status : "pending"
  return {
    ticketId: raw.ticketId.trim(),
    chapterNumber: Math.floor(raw.chapterNumber),
    filePath: raw.filePath.trim(),
    expectedSha256: raw.expectedSha256.trim().toLowerCase(),
    matchedTerms: normalizeStringArray(raw.matchedTerms),
    hits,
    status,
    ...(typeof raw.resolutionNote === "string" && raw.resolutionNote.trim()
      ? { resolutionNote: raw.resolutionNote.trim() }
      : {}),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  }
}

function normalizeReplacementMap(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (k.trim() && typeof v === "string") {
      out[k] = v
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function normalizeCanonSupersedeMeta(raw: unknown): RetconCanonSupersedeMeta | undefined {
  if (!isPlainRecord(raw)) return undefined
  const oldEdgeIds = normalizeStringArray(raw.oldEdgeIds)
  const capChapter =
    typeof raw.capChapter === "number" && Number.isFinite(raw.capChapter) && raw.capChapter >= 1
      ? Math.floor(raw.capChapter)
      : undefined
  if (capChapter === undefined) return undefined
  const newEdges: PreWriteCandidateNewEdge[] = []
  if (Array.isArray(raw.newEdges)) {
    for (const edgeRaw of raw.newEdges) {
      if (
        isPlainRecord(edgeRaw)
        && typeof edgeRaw.id === "string"
        && typeof edgeRaw.source_id === "string"
        && typeof edgeRaw.target_id === "string"
        && typeof edgeRaw.predicate === "string"
      ) {
        newEdges.push({
          id: edgeRaw.id,
          source_id: edgeRaw.source_id,
          target_id: edgeRaw.target_id,
          predicate: edgeRaw.predicate,
          ...(typeof edgeRaw.edge_kind === "string" ? { edge_kind: edgeRaw.edge_kind } : {}),
          ...(typeof edgeRaw.valid_at === "number" ? { valid_at: edgeRaw.valid_at } : {}),
          ...(typeof edgeRaw.invalid_at === "number" ? { invalid_at: edgeRaw.invalid_at } : {}),
        })
      }
    }
  }
  return {
    oldEdgeIds,
    capChapter,
    ...(newEdges.length > 0 ? { newEdges } : {}),
    ...(typeof raw.causedBy === "string" && raw.causedBy.trim() ? { causedBy: raw.causedBy.trim() } : {}),
  }
}

function normalizePlan(raw: unknown): RetconPlan | null {
  if (!isPlainRecord(raw)) return null
  if (
    typeof raw.planId !== "string"
    || !raw.planId.trim()
    || typeof raw.title !== "string"
    || typeof raw.targetEntity !== "string"
    || typeof raw.oldFact !== "string"
    || typeof raw.newFact !== "string"
  ) {
    return null
  }
  const tickets: RetconTicket[] = []
  if (Array.isArray(raw.tickets)) {
    for (const tRaw of raw.tickets) {
      const ticket = normalizeTicket(tRaw)
      if (ticket) tickets.push(ticket)
    }
  }
  const replacementMap = normalizeReplacementMap(raw.replacementMap)
  const canonSupersedeMeta = normalizeCanonSupersedeMeta(raw.canonSupersedeMeta)
  return {
    planId: raw.planId.trim(),
    title: raw.title,
    targetEntity: raw.targetEntity,
    expandedTerms: normalizeStringArray(raw.expandedTerms),
    oldFact: raw.oldFact,
    newFact: raw.newFact,
    ...(replacementMap ? { replacementMap } : {}),
    ...(canonSupersedeMeta ? { canonSupersedeMeta } : {}),
    tickets,
    status: isValidPlanStatus(raw.status) ? raw.status : "open",
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  }
}

/**
 * 读取 `.novel/retcon-plans.json`。仅 ENOENT 返回空存储；损坏 JSON 或非法结构 fail-closed 抛错。
 */
export async function loadRetconPlans(
  projectPath: string,
  deps?: RetconWorkflowIoDeps,
): Promise<RetconPlansStore> {
  const io = resolveIoDeps(deps)
  let raw: string
  try {
    raw = await io.readFile(retconPlansPath(projectPath))
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return emptyRetconPlansStore()
    }
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(`[retcon-workflow] retcon-plans.json 损坏：${toErrorMessage(err)}`)
  }
  if (!isPlainRecord(parsed) || !Array.isArray(parsed.plans)) {
    throw new Error("[retcon-workflow] retcon-plans.json 缺少有效的 plans 数组")
  }
  const plans: RetconPlan[] = []
  for (const item of parsed.plans) {
    const plan = normalizePlan(item)
    if (plan) plans.push(plan)
  }
  return {
    schemaVersion: RETCON_PLANS_SCHEMA_VERSION,
    plans,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
  }
}

function scanChapterHits(
  content: string,
  expandedTerms: readonly string[],
  contextRadiusLines: number,
): { matchedTerms: string[]; hits: RetconLineHit[] } {
  const lines = content.split(/\r?\n/)
  const matchedSet = new Set<string>()
  const hits: RetconLineHit[] = []

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx]!
    const lineMatchedTerms: string[] = []
    for (const term of expandedTerms) {
      if (lineText.includes(term)) {
        lineMatchedTerms.push(term)
        matchedSet.add(term)
      }
    }
    if (lineMatchedTerms.length === 0) continue

    const start = Math.max(0, idx - contextRadiusLines)
    const end = Math.min(lines.length - 1, idx + contextRadiusLines)
    const contextSnippet = lines.slice(start, end + 1).join("\n")

    for (const term of lineMatchedTerms) {
      hits.push({
        lineNumber: idx + 1,
        matchedTerm: term,
        lineText,
        contextSnippet,
      })
    }
  }

  return {
    matchedTerms: Array.from(matchedSet),
    hits,
  }
}

async function persistRetconPlansStore(
  projectPath: string,
  store: RetconPlansStore,
  io: ResolvedRetconIoDeps,
): Promise<void> {
  const novelDir = `${normalizePath(projectPath).replace(/\/+$/, "")}/.novel`
  await io.createDirectory(novelDir)
  await io.writeFileAtomic(retconPlansPath(projectPath), `${JSON.stringify(store, null, 2)}\n`)
}

/**
 * 扫描全书章节并结合 `entity-aliases.json` 展开别称，生成按章分组的 Retcon 工单并持久化到 `.novel/retcon-plans.json`。
 */
export async function createRetconPlan(
  projectPath: string,
  input: CreateRetconPlanInput,
  deps?: RetconWorkflowIoDeps,
): Promise<RetconPlan> {
  const targetEntity = input.targetEntity.trim()
  if (!targetEntity) {
    throw new Error("[retcon-workflow] targetEntity 不能为空")
  }
  const title = input.title.trim()
  if (!title) {
    throw new Error("[retcon-workflow] title 不能为空")
  }

  const io = resolveIoDeps(deps)
  const aliasStore = input.aliasStore ?? (await io.loadEntityAliases(projectPath))
  const expandedTerms = expandRetconTermsWithAliases(targetEntity, aliasStore, input.extraTerms)
  const chapters = input.chapters
    ? [...input.chapters].sort((a, b) => a.chapterNumber - b.chapterNumber)
    : await io.loadChapterSources(projectPath)
  const contextRadius = Math.max(0, Math.floor(input.contextRadiusLines ?? 1))
  const timestamp = io.now()

  const planId =
    input.planId?.trim()
    || `retcon-${(await io.sha256(`${title}|${targetEntity}|${input.oldFact}|${input.newFact}|${timestamp}`)).slice(0, 12)}`

  const tickets: RetconTicket[] = []
  for (const chapter of chapters) {
    const scan = scanChapterHits(chapter.content, expandedTerms, contextRadius)
    if (scan.hits.length === 0) continue
    const expectedSha256 = (await io.sha256(chapter.content)).toLowerCase()
    tickets.push({
      ticketId: `${planId}-ch${String(chapter.chapterNumber).padStart(4, "0")}`,
      chapterNumber: chapter.chapterNumber,
      filePath: normalizePath(chapter.filePath),
      expectedSha256,
      matchedTerms: scan.matchedTerms,
      hits: scan.hits,
      status: "pending",
      updatedAt: timestamp,
    })
  }

  const replacementMap = input.replacementMap ? normalizeReplacementMap({ ...input.replacementMap }) : undefined
  const plan: RetconPlan = {
    planId,
    title,
    targetEntity,
    expandedTerms,
    oldFact: input.oldFact,
    newFact: input.newFact,
    ...(replacementMap ? { replacementMap } : {}),
    ...(input.canonSupersedeMeta ? { canonSupersedeMeta: input.canonSupersedeMeta } : {}),
    tickets,
    status: "open",
    createdAt: timestamp,
    updatedAt: timestamp,
  }

  return withProjectLock(`retcon-plans:${projectPath}`, async () => {
    const store = await loadRetconPlans(projectPath, io)
    const nextPlans = store.plans.filter((p) => p.planId !== plan.planId)
    nextPlans.push(plan)
    await persistRetconPlansStore(
      projectPath,
      {
        schemaVersion: RETCON_PLANS_SCHEMA_VERSION,
        plans: nextPlans,
        updatedAt: timestamp,
      },
      io,
    )
    return plan
  })
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let offset = 0
  while (offset <= haystack.length) {
    const at = haystack.indexOf(needle, offset)
    if (at === -1) break
    count += 1
    offset = at + needle.length
  }
  return count
}

function groupTicketHitsByLine(hits: readonly RetconLineHit[]): Map<number, RetconLineHit[]> {
  const hitsByLine = new Map<number, RetconLineHit[]>()
  for (const hit of hits) {
    const list = hitsByLine.get(hit.lineNumber) ?? []
    list.push(hit)
    hitsByLine.set(hit.lineNumber, list)
  }
  return hitsByLine
}

function applyLineReplacements(
  originalLine: string,
  lineHits: readonly RetconLineHit[],
  replacementMap: Readonly<Record<string, string>>,
): string | null {
  let replacedLine = originalLine
  let appliedAny = false
  for (const hit of lineHits) {
    const replacement = replacementMap[hit.matchedTerm]
    if (replacement !== undefined && replacement !== hit.matchedTerm) {
      replacedLine = replacedLine.split(hit.matchedTerm).join(replacement)
      appliedAny = true
    }
  }
  if (!appliedAny || replacedLine === originalLine) {
    return null
  }
  return replacedLine
}

function compileTicketLineEdits(
  hits: readonly RetconLineHit[],
  content: string,
  replacementMap: Readonly<Record<string, string>>,
): { edits: RetconPatchEdit[]; manualLines: number[] } {
  const edits: RetconPatchEdit[] = []
  const manualLines: number[] = []
  const seenFind = new Set<string>()
  const hitsByLine = groupTicketHitsByLine(hits)

  for (const [lineNumber, lineHits] of hitsByLine.entries()) {
    const originalLine = lineHits[0]!.lineText
    const replacedLine = applyLineReplacements(originalLine, lineHits, replacementMap)
    if (replacedLine === null) {
      manualLines.push(lineNumber)
      continue
    }
    if (countOccurrences(content, originalLine) !== 1 || seenFind.has(originalLine)) {
      manualLines.push(lineNumber)
      continue
    }
    seenFind.add(originalLine)
    edits.push({ find: originalLine, replace: replacedLine })
  }

  return { edits, manualLines }
}

function sliceEditsIntoChunks(
  ticket: RetconTicket,
  normalizedPath: string,
  edits: readonly RetconPatchEdit[],
  maxEdits: number,
): RetconPatchChunk[] {
  const totalChunks = Math.ceil(edits.length / maxEdits)
  const out: RetconPatchChunk[] = []
  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
    const slice = edits.slice(chunkIndex * maxEdits, (chunkIndex + 1) * maxEdits)
    out.push({
      ticketId: ticket.ticketId,
      chapterNumber: ticket.chapterNumber,
      filePath: normalizedPath,
      chunkIndex,
      totalChunks,
      expectedSha256: ticket.expectedSha256,
      edits: slice,
    })
  }
  return out
}

/**
 * 为 Retcon 计划编译兼容 `draft.patch`（`expectedSha256` + 单片 <= 25 edits）的分片补丁派发计划。
 * 若章节内容 SHA-256 已漂移则归入 `staleTickets`；未配置映射或行锚点不唯一时降级为 `manualGuidance`。
 */
export async function compileRetconPatchDispatchPlan(
  plan: RetconPlan,
  chapterContentsByPath: Readonly<Record<string, string>>,
  options?: { maxEditsPerChunk?: number; sha256?: (content: string) => Promise<string> },
): Promise<RetconPatchDispatchPlan> {
  const maxEdits = Math.max(
    1,
    Math.min(MAX_RETCON_PATCH_EDITS, Math.floor(options?.maxEditsPerChunk ?? MAX_RETCON_PATCH_EDITS)),
  )
  const hashFn = options?.sha256 ?? computeCheckpointDigest
  const replacementMap = plan.replacementMap ?? {}

  const chunks: RetconPatchChunk[] = []
  const manualGuidance: RetconPatchManualItem[] = []
  const staleTickets: string[] = []
  let readyTicketCount = 0

  for (const ticket of plan.tickets) {
    if (ticket.status === "verified" || ticket.status === "dismissed") continue
    const normalizedPath = normalizePath(ticket.filePath)
    const content = chapterContentsByPath[normalizedPath] ?? chapterContentsByPath[ticket.filePath]
    if (typeof content !== "string") {
      manualGuidance.push({
        ticketId: ticket.ticketId,
        chapterNumber: ticket.chapterNumber,
        filePath: normalizedPath,
        reason: "未提供章节正文内容，无法自动编译补丁",
        lineNumbers: Array.from(new Set(ticket.hits.map((h) => h.lineNumber))),
      })
      continue
    }

    const liveSha = (await hashFn(content)).toLowerCase()
    if (liveSha !== ticket.expectedSha256.toLowerCase()) {
      staleTickets.push(ticket.ticketId)
      continue
    }

    const { edits, manualLines } = compileTicketLineEdits(ticket.hits, content, replacementMap)
    if (edits.length > 0) {
      readyTicketCount += 1
      chunks.push(...sliceEditsIntoChunks(ticket, normalizedPath, edits, maxEdits))
    }

    if (manualLines.length > 0) {
      manualGuidance.push({
        ticketId: ticket.ticketId,
        chapterNumber: ticket.chapterNumber,
        filePath: normalizedPath,
        reason: "部分命中行缺少确定性替换映射或锚点行在章内不唯一，需人工/精修审阅",
        lineNumbers: manualLines.sort((a, b) => a - b),
      })
    }
  }

  return {
    planId: plan.planId,
    chunks,
    manualGuidance,
    staleTickets,
    readyTicketCount,
  }
}

function buildCanonSupersedePayload(plan: RetconPlan): CanonSupersedePendingPayload | null {
  const activeTickets = plan.tickets.filter((t) => t.status !== "dismissed")
  if (activeTickets.length === 0) return null
  const allVerified = activeTickets.every((t) => t.status === "verified")
  if (!allVerified) return null

  const minAffectedChapter = activeTickets.reduce(
    (min, ticket) => Math.min(min, ticket.chapterNumber),
    activeTickets[0]!.chapterNumber,
  )
  const meta = plan.canonSupersedeMeta
  const request: CanonSupersedeRequestInput = {
    old_edge_ids: meta ? [...meta.oldEdgeIds] : [],
    cap_chapter: meta ? meta.capChapter : minAffectedChapter,
    new_edges: meta?.newEdges ? [...meta.newEdges] : [],
    caused_by: meta?.causedBy ?? `retcon:${plan.planId}`,
  }

  return {
    action: "canon.write",
    operation: "supersede_edges",
    draftFirstOnly: true,
    planId: plan.planId,
    verifiedTicketIds: activeTickets.map((t) => t.ticketId),
    request,
  }
}

/**
 * 原子更新单张 Retcon 工单状态；当计划下全部非 dismissed 工单均为 `verified` 时，
 * 返回可供外层按 Draft-first 流程提交 `canon.write(supersede_edges)` 的待提交载荷（不越权直写 Canon）。
 */
export async function resolveRetconTicket(
  projectPath: string,
  input: ResolveRetconTicketInput,
  deps?: RetconWorkflowIoDeps,
): Promise<ResolveRetconTicketResult> {
  if (!isValidTicketStatus(input.status)) {
    throw new Error(`[retcon-workflow] 非法工单状态：${String(input.status)}`)
  }
  const io = resolveIoDeps(deps)
  const timestamp = io.now()

  return withProjectLock(`retcon-plans:${projectPath}`, async () => {
    const store = await loadRetconPlans(projectPath, io)
    const planIndex = store.plans.findIndex((p) => p.planId === input.planId)
    if (planIndex === -1) {
      throw new Error(`[retcon-workflow] 未找到 Retcon 计划：${input.planId}`)
    }
    const existingPlan = store.plans[planIndex]!
    const ticketIndex = existingPlan.tickets.findIndex((t) => t.ticketId === input.ticketId)
    if (ticketIndex === -1) {
      throw new Error(`[retcon-workflow] 计划 ${input.planId} 下未找到工单：${input.ticketId}`)
    }

    const existingTicket = existingPlan.tickets[ticketIndex]!
    const updatedTicket: RetconTicket = {
      ...existingTicket,
      status: input.status,
      ...(input.updatedSha256?.trim() ? { expectedSha256: input.updatedSha256.trim().toLowerCase() } : {}),
      ...(input.resolutionNote?.trim()
        ? { resolutionNote: input.resolutionNote.trim() }
        : existingTicket.resolutionNote
          ? { resolutionNote: existingTicket.resolutionNote }
          : {}),
      updatedAt: timestamp,
    }

    const nextTickets = existingPlan.tickets.map((t, idx) => (idx === ticketIndex ? updatedTicket : t))
    const provisionalPlan: RetconPlan = {
      ...existingPlan,
      tickets: nextTickets,
      updatedAt: timestamp,
    }
    const canonSupersedePayload = buildCanonSupersedePayload(provisionalPlan)
    const readyForCanonSupersede = canonSupersedePayload !== null
    const allDismissed = nextTickets.length > 0 && nextTickets.every((t) => t.status === "dismissed")
    const nextPlanStatus: RetconPlanStatus = readyForCanonSupersede
      ? "ready_for_canon_supersede"
      : allDismissed
        ? "completed"
        : "open"

    const updatedPlan: RetconPlan = {
      ...provisionalPlan,
      status: nextPlanStatus,
    }
    const nextPlans = store.plans.map((p, idx) => (idx === planIndex ? updatedPlan : p))
    await persistRetconPlansStore(
      projectPath,
      {
        schemaVersion: RETCON_PLANS_SCHEMA_VERSION,
        plans: nextPlans,
        updatedAt: timestamp,
      },
      io,
    )

    return {
      plan: updatedPlan,
      ticket: updatedTicket,
      readyForCanonSupersede,
      canonSupersedePayload,
    }
  })
}
