// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * causal-chain-graph.ts — 反转前置铺垫充足度与因果图谱审计引擎（Issue #118，零 LLM 确定性引擎）。
 *
 * - 单一写者原子存储：`.novel/causal-graph.json`（经 `withProjectLock` + `writeFileAtomic` 保护，
 *   对损坏 JSON 严格 fail-closed 抛错，防止静默覆写清空因果链）。
 * - `linkCausalChain`：校验因果 DAG 合法性（`setupChapter <= catalystChapter <= payoffChapter` 且无环），
 *   原子 upsert 因果边。
 * - `auditSetupPayoffSufficiency`：交叉关联因果图谱、伏笔追踪器与历史章节摘要，
 *   识别高潮/反转章的「机械降神」风险（`deus_ex_machina_risk`），输出充足度评分与前置补埋建议。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { loadChapterSummaries, type ChapterSummaryEntry } from "../chapter/chapter-summaries"
import { withProjectLock } from "../novel-locks"
import { loadForeshadowingTracker, type Foreshadowing } from "./foreshadowing-tracker"

export const CAUSAL_CHAIN_GRAPH_FILE = ".novel/causal-graph.json"
const CAUSAL_CHAIN_GRAPH_SCHEMA_VERSION = 1 as const
const DEFAULT_MIN_SETUP_LEAD_CHAPTERS = 2
const MAX_CAUSAL_CHAPTER_NUMBER = 100_000

const CAUSAL_CHAIN_STATUSES = [
  "planned",
  "planted",
  "triggered",
  "paid_off",
] as const

export type CausalChainStatus = (typeof CAUSAL_CHAIN_STATUSES)[number]
export type CausalAuditRiskLevel = "low" | "medium" | "high"
export type UnanchoredPayoffReason =
  | "missing_prior_setup"
  | "insufficient_lead"
  | "unanchored_reversal_entity"

export interface CausalChainLink {
  id: string
  setupChapter: number
  setupSummary: string
  setupNodeId?: string
  catalystChapter?: number
  catalystSummary?: string
  catalystNodeId?: string
  payoffChapter: number
  payoffSummary: string
  payoffNodeId?: string
  foreshadowingId?: string
  entities: string[]
  status: CausalChainStatus
  updatedAt: string
}

export interface CausalChainGraphStore {
  schemaVersion: 1
  links: CausalChainLink[]
  updatedAt: string
}

export interface LinkCausalChainInput {
  id?: string
  setupChapter: number
  setupSummary: string
  setupNodeId?: string
  catalystChapter?: number
  catalystSummary?: string
  catalystNodeId?: string
  payoffChapter: number
  payoffSummary: string
  payoffNodeId?: string
  foreshadowingId?: string
  entities?: string[]
  status?: CausalChainStatus
}

export interface LinkCausalChainResult {
  link: CausalChainLink
  created: boolean
  totalLinks: number
  store: CausalChainGraphStore
}

export interface AuditSetupPayoffOptions {
  chapterNumber?: number
  targetChapters?: number[]
  climaxChapters?: number[]
  minSetupLeadChapters?: number
}

export interface UnanchoredPayoffFinding {
  chapterNumber: number
  riskType: "deus_ex_machina_risk"
  reason: UnanchoredPayoffReason
  leadChapters: number | null
  requiredLeadChapters: number
  summary: string
  entities: string[]
  linkId?: string
}

export interface PrePlantingSuggestion {
  targetPayoffChapter: number
  recommendedWindow: [number, number]
  suggestedEntities: string[]
  foreshadowingHook: string
  rationale: string
}

export interface ChapterPayoffAuditEntry {
  chapterNumber: number
  isClimaxOrReversal: boolean
  anchoredLinkCount: number
  unanchoredLinkCount: number
  priorForeshadowingCount: number
  deusExMachinaRisk: boolean
  chapterRiskScore: number
}

export interface SetupPayoffSufficiencyReport {
  sufficiencyScore: number
  deusExMachinaRiskScore: number
  riskLevel: CausalAuditRiskLevel
  minSetupLeadChapters: number
  totalLinks: number
  auditedChapters: number[]
  chapterAudits: ChapterPayoffAuditEntry[]
  unanchoredPayoffs: UnanchoredPayoffFinding[]
  prePlantingSuggestions: PrePlantingSuggestion[]
  warnings: string[]
}

const VALID_STATUS_SET = new Set<string>(CAUSAL_CHAIN_STATUSES)
const CLIMAX_REVERSAL_RE =
  /(?:反转|逆转|高潮|决战|破局|翻盘|真相大白|底牌|绝杀|暗道|秘道|奇袭|终局|揭穿|反杀|伏诛|绝境反击|惊天秘密)/
const PAYOFF_ENTITY_STOPWORDS = new Set<string>([
  "本章", "主角", "众人", "此时", "突然", "最终", "竟然", "原来", "其实", "然而", "但是", "因此",
  "因为", "所以", "已经", "开始", "之后", "之前", "随后", "立即", "立刻", "发现", "揭露", "反转",
  "破局", "高潮", "决战", "真相", "状态", "关系", "线索", "事件", "目标", "计划", "结果",
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isMissingFileErr(err: unknown): boolean {
  if (isFileNotFoundError(err)) return true
  return /ENOENT|not found|no such file|does not exist|os error 2|系统找不到/i.test(
    toErrorMessage(err),
  )
}

function causalGraphPath(projectPath: string): string {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  return `${root}/${CAUSAL_CHAIN_GRAPH_FILE}`
}

function causalGraphLockKey(projectPath: string): string {
  return `causal-chain-graph:${normalizePath(projectPath).replace(/\/+$/, "")}`
}

function assertPositiveChapter(value: unknown, field: string): number {
  if (
    typeof value !== "number"
    || !Number.isInteger(value)
    || value < 1
    || value > MAX_CAUSAL_CHAPTER_NUMBER
  ) {
    throw new Error(`causal-chain-graph: ${field} 必须是 1..${MAX_CAUSAL_CHAPTER_NUMBER} 的整数`)
  }
  return value
}

function assertNonEmptyText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`causal-chain-graph: ${field} 必须是非空字符串`)
  }
  return value.trim()
}

function normalizeEntities(raw: unknown): string[] {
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

function normalizeStatus(raw: unknown): CausalChainStatus {
  if (typeof raw === "string" && VALID_STATUS_SET.has(raw)) {
    return raw as CausalChainStatus
  }
  return "planned"
}

function normalizeConceptKey(text: string): string {
  return text.trim().toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "")
}

/** 创建空的因果图谱存储结构（纯函数）。 */
function createEmptyCausalChainGraphStore(now = ""): CausalChainGraphStore {
  return {
    schemaVersion: CAUSAL_CHAIN_GRAPH_SCHEMA_VERSION,
    links: [],
    updatedAt: now,
  }
}

function normalizeOptionalNodeId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function normalizeNodeKey(nodeId: string): string {
  return `node:${nodeId.trim().toLowerCase()}`
}

function parseStoredLink(raw: unknown, index: number): CausalChainLink {
  if (!isPlainRecord(raw)) {
    throw new Error(`causal-chain-graph: links[${index}] 必须是对象`)
  }
  const id = assertNonEmptyText(raw.id, `links[${index}].id`)
  const setupChapter = assertPositiveChapter(raw.setupChapter, `links[${index}].setupChapter`)
  const setupSummary = assertNonEmptyText(raw.setupSummary, `links[${index}].setupSummary`)
  const setupNodeId = normalizeOptionalNodeId(raw.setupNodeId)
  const payoffChapter = assertPositiveChapter(raw.payoffChapter, `links[${index}].payoffChapter`)
  const payoffSummary = assertNonEmptyText(raw.payoffSummary, `links[${index}].payoffSummary`)
  const payoffNodeId = normalizeOptionalNodeId(raw.payoffNodeId)
  const catalystChapter =
    raw.catalystChapter !== undefined
      ? assertPositiveChapter(raw.catalystChapter, `links[${index}].catalystChapter`)
      : undefined
  const catalystSummary =
    typeof raw.catalystSummary === "string" && raw.catalystSummary.trim().length > 0
      ? raw.catalystSummary.trim()
      : undefined
  const catalystNodeId = normalizeOptionalNodeId(raw.catalystNodeId)
  const foreshadowingId =
    typeof raw.foreshadowingId === "string" && raw.foreshadowingId.trim().length > 0
      ? raw.foreshadowingId.trim()
      : undefined
  return {
    id,
    setupChapter,
    setupSummary,
    ...(setupNodeId ? { setupNodeId } : {}),
    ...(catalystChapter !== undefined ? { catalystChapter } : {}),
    ...(catalystSummary ? { catalystSummary } : {}),
    ...(catalystNodeId ? { catalystNodeId } : {}),
    payoffChapter,
    payoffSummary,
    ...(payoffNodeId ? { payoffNodeId } : {}),
    ...(foreshadowingId ? { foreshadowingId } : {}),
    entities: normalizeEntities(raw.entities),
    status: normalizeStatus(raw.status),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  }
}

function parseCausalGraphJson(rawText: string, filePath: string): CausalChainGraphStore {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (err) {
    throw new Error(`causal-chain-graph: ${filePath} JSON 损坏，已 fail-closed 拒绝覆写：${toErrorMessage(err)}`)
  }
  if (!isPlainRecord(parsed) || !Array.isArray(parsed.links)) {
    throw new Error(`causal-chain-graph: ${filePath} 顶层结构非法（缺少 links 数组）`)
  }
  const links = parsed.links.map((item, idx) => parseStoredLink(item, idx))
  return {
    schemaVersion: CAUSAL_CHAIN_GRAPH_SCHEMA_VERSION,
    links,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
  }
}

async function readCausalGraphUnlocked(projectPath: string): Promise<CausalChainGraphStore> {
  const filePath = causalGraphPath(projectPath)
  try {
    const raw = await readFile(filePath)
    if (raw.trim().length === 0) {
      throw new Error(`causal-chain-graph: ${filePath} 内容为空，已 fail-closed 拒绝覆写`)
    }
    return parseCausalGraphJson(raw, filePath)
  } catch (err) {
    if (isMissingFileErr(err)) {
      return createEmptyCausalChainGraphStore()
    }
    throw err
  }
}

async function writeCausalGraphUnlocked(
  projectPath: string,
  store: CausalChainGraphStore,
): Promise<CausalChainGraphStore> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  await createDirectory(`${root}/.novel`)
  const sortedLinks = [...store.links].sort(
    (a, b) =>
      a.payoffChapter - b.payoffChapter
      || a.setupChapter - b.setupChapter
      || a.id.localeCompare(b.id),
  )
  const next: CausalChainGraphStore = {
    schemaVersion: CAUSAL_CHAIN_GRAPH_SCHEMA_VERSION,
    links: sortedLinks,
    updatedAt: new Date().toISOString(),
  }
  await writeFileAtomic(causalGraphPath(projectPath), `${JSON.stringify(next, null, 2)}\n`)
  return next
}

/** 读取 `.novel/causal-graph.json`（缺失返回空存储；JSON 损坏时严格 fail-closed 抛错）。 */
export async function loadCausalChainGraph(projectPath: string): Promise<CausalChainGraphStore> {
  return readCausalGraphUnlocked(projectPath)
}

function resolveLinkGraphNodes(link: CausalChainLink): {
  setupNode: string
  catalystNode: string | null
  payoffNode: string
} {
  const setupNode = link.setupNodeId
    ? normalizeNodeKey(link.setupNodeId)
    : `link:${link.id}:setup`
  const payoffNode = link.payoffNodeId
    ? normalizeNodeKey(link.payoffNodeId)
    : `link:${link.id}:payoff`
  const hasCatalyst = Boolean(link.catalystNodeId || link.catalystSummary || link.catalystChapter !== undefined)
  const catalystNode = hasCatalyst
    ? (link.catalystNodeId ? normalizeNodeKey(link.catalystNodeId) : `link:${link.id}:catalyst`)
    : null
  return { setupNode, catalystNode, payoffNode }
}

function validateLinkOrder(link: CausalChainLink): void {
  if (link.setupChapter > link.payoffChapter) {
    throw new Error(
      `causal-chain-graph: 检测到逆向因果（setupChapter=${link.setupChapter} > payoffChapter=${link.payoffChapter}）`,
    )
  }
  if (link.catalystChapter !== undefined) {
    if (link.setupChapter > link.catalystChapter) {
      throw new Error(
        `causal-chain-graph: 检测到逆向因果（setupChapter=${link.setupChapter} > catalystChapter=${link.catalystChapter}）`,
      )
    }
    if (link.catalystChapter > link.payoffChapter) {
      throw new Error(
        `causal-chain-graph: 检测到逆向因果（catalystChapter=${link.catalystChapter} > payoffChapter=${link.payoffChapter}）`,
      )
    }
  }
  const { setupNode, catalystNode, payoffNode } = resolveLinkGraphNodes(link)
  if (setupNode === payoffNode) {
    throw new Error("causal-chain-graph: 检测到自环因果（setupNodeId 与 payoffNodeId 相同）")
  }
  if (catalystNode && (catalystNode === setupNode || catalystNode === payoffNode)) {
    throw new Error("causal-chain-graph: 检测到自环因果（catalystNodeId 与端点重复）")
  }
  if (!link.setupNodeId && !link.payoffNodeId && link.setupChapter === link.payoffChapter) {
    const setupKey = normalizeConceptKey(link.setupSummary)
    const payoffKey = normalizeConceptKey(link.payoffSummary)
    if (setupKey && setupKey === payoffKey) {
      throw new Error("causal-chain-graph: 检测到自环因果（同章 setupSummary 与 payoffSummary 相同）")
    }
  }
}

function addDirectedEdge(adj: Map<string, Set<string>>, from: string, to: string): void {
  if (!from || !to) return
  let targets = adj.get(from)
  if (!targets) {
    targets = new Set<string>()
    adj.set(from, targets)
  }
  targets.add(to)
}

function buildCausalAdjacency(links: readonly CausalChainLink[]): Map<string, Set<string>> {
  const adj = new Map<string, Set<string>>()
  for (const link of links) {
    const { setupNode, catalystNode, payoffNode } = resolveLinkGraphNodes(link)
    if (catalystNode) {
      addDirectedEdge(adj, setupNode, catalystNode)
      addDirectedEdge(adj, catalystNode, payoffNode)
    } else {
      addDirectedEdge(adj, setupNode, payoffNode)
    }
  }
  return adj
}

function assertDagAcyclic(links: readonly CausalChainLink[]): void {
  const adj = buildCausalAdjacency(links)
  const color = new Map<string, 0 | 1 | 2>()

  const visit = (node: string): boolean => {
    color.set(node, 1)
    const neighbors = adj.get(node)
    if (neighbors) {
      for (const next of neighbors) {
        const state = color.get(next) ?? 0
        if (state === 1) return true
        if (state === 0 && visit(next)) return true
      }
    }
    color.set(node, 2)
    return false
  }

  for (const node of adj.keys()) {
    if ((color.get(node) ?? 0) === 0 && visit(node)) {
      throw new Error("causal-chain-graph: 检测到因果图谱环路（DAG 校验失败，已 fail-closed 拒绝写入）")
    }
  }
}

function generateCausalLinkId(
  existing: readonly CausalChainLink[],
  setupChapter: number,
  payoffChapter: number,
): string {
  const existingIds = new Set(existing.map((item) => item.id))
  const prefix = `causal-ch${setupChapter}-to-ch${payoffChapter}`
  let seq = 1
  while (existingIds.has(`${prefix}-${seq}`)) {
    seq += 1
  }
  return `${prefix}-${seq}`
}

function buildValidatedLink(
  input: LinkCausalChainInput,
  existing: readonly CausalChainLink[],
  nowIso: string,
): CausalChainLink {
  const setupChapter = assertPositiveChapter(input.setupChapter, "setupChapter")
  const setupSummary = assertNonEmptyText(input.setupSummary, "setupSummary")
  const payoffChapter = assertPositiveChapter(input.payoffChapter, "payoffChapter")
  const payoffSummary = assertNonEmptyText(input.payoffSummary, "payoffSummary")
  const catalystChapter =
    input.catalystChapter !== undefined
      ? assertPositiveChapter(input.catalystChapter, "catalystChapter")
      : undefined
  const catalystSummary =
    typeof input.catalystSummary === "string" && input.catalystSummary.trim().length > 0
      ? input.catalystSummary.trim()
      : undefined
  if (input.status !== undefined && !VALID_STATUS_SET.has(input.status)) {
    throw new Error(`causal-chain-graph: 非法 status 值：${String(input.status)}`)
  }
  const id =
    typeof input.id === "string" && input.id.trim().length > 0
      ? input.id.trim()
      : generateCausalLinkId(existing, setupChapter, payoffChapter)
  const foreshadowingId =
    typeof input.foreshadowingId === "string" && input.foreshadowingId.trim().length > 0
      ? input.foreshadowingId.trim()
      : undefined

  const setupNodeId = normalizeOptionalNodeId(input.setupNodeId)
  const catalystNodeId = normalizeOptionalNodeId(input.catalystNodeId)
  const payoffNodeId = normalizeOptionalNodeId(input.payoffNodeId)

  const link: CausalChainLink = {
    id,
    setupChapter,
    setupSummary,
    ...(setupNodeId ? { setupNodeId } : {}),
    ...(catalystChapter !== undefined ? { catalystChapter } : {}),
    ...(catalystSummary ? { catalystSummary } : {}),
    ...(catalystNodeId ? { catalystNodeId } : {}),
    payoffChapter,
    payoffSummary,
    ...(payoffNodeId ? { payoffNodeId } : {}),
    ...(foreshadowingId ? { foreshadowingId } : {}),
    entities: normalizeEntities(input.entities),
    status: normalizeStatus(input.status),
    updatedAt: nowIso,
  }
  validateLinkOrder(link)
  return link
}

/**
 * 校验因果 DAG 合法性（时间单调 + 无环）并原子 upsert 至 `.novel/causal-graph.json`。
 */
export async function linkCausalChain(
  projectPath: string,
  input: LinkCausalChainInput,
): Promise<LinkCausalChainResult> {
  return withProjectLock(causalGraphLockKey(projectPath), async () => {
    const store = await readCausalGraphUnlocked(projectPath)
    const nowIso = new Date().toISOString()
    const candidate = buildValidatedLink(input, store.links, nowIso)
    const existingIdx = store.links.findIndex((item) => item.id === candidate.id)
    const nextLinks =
      existingIdx >= 0
        ? store.links.map((item, idx) => (idx === existingIdx ? candidate : item))
        : [...store.links, candidate]

    assertDagAcyclic(nextLinks)
    const saved = await writeCausalGraphUnlocked(projectPath, {
      ...store,
      links: nextLinks,
    })
    return {
      link: candidate,
      created: existingIdx < 0,
      totalLinks: saved.links.length,
      store: saved,
    }
  })
}

function extractSummaryEntities(entry: ChapterSummaryEntry): string[] {
  const out = new Set<string>()
  for (const sc of entry.stateChanges) {
    const name = sc.entity.trim()
    if (name.length >= 2 && name !== "?" && !PAYOFF_ENTITY_STOPWORDS.has(name)) {
      out.add(name)
    }
  }
  const combined = `${entry.happened} ${entry.keyReveals.join(" ")}`
  const quoted = combined.match(/[「『“"《]([^」』”"》]{2,12})[」』”"》]/g) ?? []
  for (const q of quoted) {
    const inner = q.slice(1, -1).trim()
    if (inner.length >= 2 && !PAYOFF_ENTITY_STOPWORDS.has(inner)) {
      out.add(inner)
    }
  }
  return [...out]
}

function isSummaryClimaxOrReversal(entry: ChapterSummaryEntry | undefined): boolean {
  if (!entry) return false
  const text = `${entry.happened} ${entry.keyReveals.join(" ")} ${entry.endingHook}`
  return CLIMAX_REVERSAL_RE.test(text)
}

function collectAuditedChapters(
  options: AuditSetupPayoffOptions,
  links: readonly CausalChainLink[],
  foreshadowings: readonly Foreshadowing[],
  summaries: readonly ChapterSummaryEntry[],
): { chapters: number[]; explicitClimaxSet: Set<number> } {
  const explicitClimaxSet = new Set<number>()
  for (const ch of options.climaxChapters ?? []) {
    if (Number.isInteger(ch) && ch >= 1) explicitClimaxSet.add(ch)
  }

  const chapterSet = new Set<number>(explicitClimaxSet)
  for (const ch of options.targetChapters ?? []) {
    if (Number.isInteger(ch) && ch >= 1) chapterSet.add(ch)
  }
  if (typeof options.chapterNumber === "number" && Number.isInteger(options.chapterNumber) && options.chapterNumber >= 1) {
    chapterSet.add(options.chapterNumber)
  }

  const hasExplicitFilter = chapterSet.size > 0
  if (!hasExplicitFilter) {
    for (const link of links) chapterSet.add(link.payoffChapter)
    for (const fs of foreshadowings) {
      if (fs.resolvedChapter !== undefined) chapterSet.add(fs.resolvedChapter)
    }
    for (const summary of summaries) {
      if (isSummaryClimaxOrReversal(summary)) chapterSet.add(summary.chapter)
    }
  }

  return {
    chapters: [...chapterSet].sort((a, b) => a - b),
    explicitClimaxSet,
  }
}

function findPriorForeshadowingsForChapter(
  foreshadowings: readonly Foreshadowing[],
  chapterNumber: number,
  minLead: number,
  chapterEntities: ReadonlySet<string>,
): Foreshadowing[] {
  return foreshadowings.filter((item) => {
    if (item.status === "abandoned") return false
    const lead = chapterNumber - item.plantedChapter
    if (lead < minLead) return false
    if (item.resolvedChapter === chapterNumber) return true
    if (
      item.targetPayoffRange
      && chapterNumber >= item.targetPayoffRange[0]
      && chapterNumber <= item.targetPayoffRange[1]
    ) {
      return true
    }
    for (const chName of item.relatedCharacters) {
      if (chapterEntities.has(chName)) return true
    }
    return false
  })
}

function collectPriorSummaryEntities(
  summaries: readonly ChapterSummaryEntry[],
  beforeChapter: number,
  minLead: number,
): Set<string> {
  const cutoff = beforeChapter - minLead
  const known = new Set<string>()
  for (const entry of summaries) {
    if (entry.chapter > cutoff) continue
    for (const entity of extractSummaryEntities(entry)) {
      known.add(entity)
    }
  }
  return known
}

function buildPrePlantingSuggestion(
  targetChapter: number,
  minLead: number,
  entities: readonly string[],
  summary: string,
): PrePlantingSuggestion {
  const windowEnd = Math.max(1, targetChapter - minLead)
  const windowStart = Math.max(1, windowEnd - Math.max(3, minLead))
  const entityLabel = entities.length > 0 ? entities.slice(0, 3).join("、") : "核心破局道具/线索"
  return {
    targetPayoffChapter: targetChapter,
    recommendedWindow: [windowStart, windowEnd],
    suggestedEntities: [...entities.slice(0, 5)],
    foreshadowingHook: `在第 ${windowStart}–${windowEnd} 章通过侧写或次要冲突提前露出「${entityLabel}」，并在触发前保留 1 次因果呼应。`,
    rationale: `第 ${targetChapter} 章反转/兑现（${summary.slice(0, 48)}）缺少提前 >=${minLead} 章的前置埋点，存在机械降神观感。`,
  }
}

interface ChapterEvaluationContext {
  chapterNumber: number
  minLead: number
  isClimax: boolean
  summary: ChapterSummaryEntry | undefined
  chapterLinks: readonly CausalChainLink[]
  priorForeshadowings: readonly Foreshadowing[]
  priorKnownEntities: ReadonlySet<string>
  foreshadowingById: ReadonlyMap<string, Foreshadowing>
}

function evaluateChapterCausalLinks(ctx: ChapterEvaluationContext): {
  anchoredLinkCount: number
  unanchoredLinkCount: number
  anchoredEntities: Set<string>
  findings: UnanchoredPayoffFinding[]
  suggestions: PrePlantingSuggestion[]
  warnings: string[]
} {
  const findings: UnanchoredPayoffFinding[] = []
  const suggestions: PrePlantingSuggestion[] = []
  const warnings: string[] = []
  const anchoredEntities = new Set<string>()
  let anchoredLinkCount = 0
  let unanchoredLinkCount = 0

  for (const link of ctx.chapterLinks) {
    const lead = ctx.chapterNumber - link.setupChapter
    if (link.foreshadowingId && !ctx.foreshadowingById.has(link.foreshadowingId)) {
      warnings.push(`因果边 ${link.id} 引用了不存在的伏笔 ID「${link.foreshadowingId}」。`)
    }
    if (link.setupChapter < ctx.chapterNumber && lead >= ctx.minLead) {
      anchoredLinkCount += 1
      for (const entity of link.entities) anchoredEntities.add(entity)
      continue
    }
    unanchoredLinkCount += 1
    findings.push({
      chapterNumber: ctx.chapterNumber,
      riskType: "deus_ex_machina_risk",
      reason: "insufficient_lead",
      leadChapters: lead,
      requiredLeadChapters: ctx.minLead,
      summary: link.payoffSummary,
      entities: [...link.entities],
      linkId: link.id,
    })
    suggestions.push(
      buildPrePlantingSuggestion(ctx.chapterNumber, ctx.minLead, link.entities, link.payoffSummary),
    )
  }

  for (const fs of ctx.priorForeshadowings) {
    for (const chName of fs.relatedCharacters) anchoredEntities.add(chName)
  }

  return { anchoredLinkCount, unanchoredLinkCount, anchoredEntities, findings, suggestions, warnings }
}

function evaluateClimaxUnanchoredRisk(
  ctx: ChapterEvaluationContext,
  anchoredLinkCount: number,
  anchoredEntities: ReadonlySet<string>,
): { findings: UnanchoredPayoffFinding[]; suggestions: PrePlantingSuggestion[] } {
  if (!ctx.isClimax) return { findings: [], suggestions: [] }
  const summaryEntities = ctx.summary ? extractSummaryEntities(ctx.summary) : []
  const hasAnyPriorAnchor = anchoredLinkCount > 0 || ctx.priorForeshadowings.length > 0

  if (!hasAnyPriorAnchor) {
    const desc = ctx.summary?.happened || `第 ${ctx.chapterNumber} 章高潮/反转兑现`
    return {
      findings: [
        {
          chapterNumber: ctx.chapterNumber,
          riskType: "deus_ex_machina_risk",
          reason: "missing_prior_setup",
          leadChapters: null,
          requiredLeadChapters: ctx.minLead,
          summary: desc,
          entities: summaryEntities,
        },
      ],
      suggestions: [buildPrePlantingSuggestion(ctx.chapterNumber, ctx.minLead, summaryEntities, desc)],
    }
  }

  if (summaryEntities.length === 0 || anchoredLinkCount > 0) {
    return { findings: [], suggestions: [] }
  }

  const unanchoredEntities = summaryEntities.filter(
    (e) => !anchoredEntities.has(e) && !ctx.priorKnownEntities.has(e),
  )
  if (unanchoredEntities.length === 0) return { findings: [], suggestions: [] }

  const desc = `高潮章核心实体「${unanchoredEntities.slice(0, 3).join("、")}」缺少前置铺垫`
  return {
    findings: [
      {
        chapterNumber: ctx.chapterNumber,
        riskType: "deus_ex_machina_risk",
        reason: "unanchored_reversal_entity",
        leadChapters: null,
        requiredLeadChapters: ctx.minLead,
        summary: desc,
        entities: unanchoredEntities,
      },
    ],
    suggestions: [buildPrePlantingSuggestion(ctx.chapterNumber, ctx.minLead, unanchoredEntities, desc)],
  }
}

function findingRiskWeight(reason: UnanchoredPayoffReason): number {
  if (reason === "missing_prior_setup") return 75
  if (reason === "insufficient_lead") return 55
  return 40
}

function evaluateSinglePayoffChapter(ctx: ChapterEvaluationContext): {
  audit: ChapterPayoffAuditEntry
  findings: UnanchoredPayoffFinding[]
  suggestions: PrePlantingSuggestion[]
  warnings: string[]
} {
  const linkEval = evaluateChapterCausalLinks(ctx)
  const climaxEval = evaluateClimaxUnanchoredRisk(
    ctx,
    linkEval.anchoredLinkCount,
    linkEval.anchoredEntities,
  )
  const findings = [...linkEval.findings, ...climaxEval.findings]
  const suggestions = [...linkEval.suggestions, ...climaxEval.suggestions]
  const riskScore = Math.min(
    100,
    findings.reduce((sum, f) => sum + findingRiskWeight(f.reason), 0),
  )

  return {
    audit: {
      chapterNumber: ctx.chapterNumber,
      isClimaxOrReversal: ctx.isClimax,
      anchoredLinkCount: linkEval.anchoredLinkCount,
      unanchoredLinkCount: linkEval.unanchoredLinkCount,
      priorForeshadowingCount: ctx.priorForeshadowings.length,
      deusExMachinaRisk: findings.length > 0,
      chapterRiskScore: riskScore,
    },
    findings,
    suggestions,
    warnings: linkEval.warnings,
  }
}

async function loadOptionalForeshadowings(
  projectPath: string,
  warnings: string[],
): Promise<Foreshadowing[]> {
  try {
    const tracker = await loadForeshadowingTracker(projectPath)
    return Array.isArray(tracker.items) ? tracker.items : []
  } catch (err) {
    const msg = toErrorMessage(err)
    logger.warn("CausalChainGraph", "加载伏笔追踪器失败，降级为空集合", { error: msg })
    warnings.push(`加载伏笔追踪器失败（已降级）：${msg}`)
    return []
  }
}

async function loadOptionalSummaries(
  projectPath: string,
  warnings: string[],
): Promise<ChapterSummaryEntry[]> {
  try {
    const store = await loadChapterSummaries(projectPath)
    return Array.isArray(store.entries) ? store.entries : []
  } catch (err) {
    const msg = toErrorMessage(err)
    logger.warn("CausalChainGraph", "加载章节摘要失败，降级为空集合", { error: msg })
    warnings.push(`加载章节摘要失败（已降级）：${msg}`)
    return []
  }
}

/**
 * 审计目标章节或全书高潮/反转章的前置铺垫充足度与「机械降神」风险。
 */
export async function auditSetupPayoffSufficiency(
  projectPath: string,
  options: AuditSetupPayoffOptions = {},
): Promise<SetupPayoffSufficiencyReport> {
  const minLead =
    typeof options.minSetupLeadChapters === "number" && Number.isInteger(options.minSetupLeadChapters) && options.minSetupLeadChapters >= 1
      ? options.minSetupLeadChapters
      : DEFAULT_MIN_SETUP_LEAD_CHAPTERS

  const warnings: string[] = []
  const [graphStore, foreshadowings, summaries] = await Promise.all([
    loadCausalChainGraph(projectPath),
    loadOptionalForeshadowings(projectPath, warnings),
    loadOptionalSummaries(projectPath, warnings),
  ])

  const { chapters, explicitClimaxSet } = collectAuditedChapters(
    options,
    graphStore.links,
    foreshadowings,
    summaries,
  )

  const summaryByChapter = new Map(summaries.map((s) => [s.chapter, s]))
  const foreshadowingById = new Map(foreshadowings.map((f) => [f.id, f]))
  const linksByPayoff = new Map<number, CausalChainLink[]>()
  for (const link of graphStore.links) {
    const list = linksByPayoff.get(link.payoffChapter) ?? []
    list.push(link)
    linksByPayoff.set(link.payoffChapter, list)
  }

  const chapterAudits: ChapterPayoffAuditEntry[] = []
  const unanchoredPayoffs: UnanchoredPayoffFinding[] = []
  const prePlantingSuggestions: PrePlantingSuggestion[] = []

  for (const ch of chapters) {
    const summary = summaryByChapter.get(ch)
    const chapterLinks = linksByPayoff.get(ch) ?? []
    const isClimax =
      explicitClimaxSet.has(ch)
      || isSummaryClimaxOrReversal(summary)
      || chapterLinks.length > 0
      || ch === options.chapterNumber
    const entitySet = new Set<string>(summary ? extractSummaryEntities(summary) : [])
    for (const link of chapterLinks) {
      for (const e of link.entities) entitySet.add(e)
    }
    const priorForeshadowings = findPriorForeshadowingsForChapter(
      foreshadowings,
      ch,
      minLead,
      entitySet,
    )
    const priorKnownEntities = collectPriorSummaryEntities(summaries, ch, minLead)

    const result = evaluateSinglePayoffChapter({
      chapterNumber: ch,
      minLead,
      isClimax,
      summary,
      chapterLinks,
      priorForeshadowings,
      priorKnownEntities,
      foreshadowingById,
    })
    chapterAudits.push(result.audit)
    unanchoredPayoffs.push(...result.findings)
    prePlantingSuggestions.push(...result.suggestions)
    warnings.push(...result.warnings)
  }

  const avgRisk =
    chapterAudits.length === 0
      ? 0
      : Math.round(
          chapterAudits.reduce((sum, item) => sum + item.chapterRiskScore, 0) / chapterAudits.length,
        )
  const deusExMachinaRiskScore = Math.max(0, Math.min(100, avgRisk))
  const sufficiencyScore = Math.max(0, Math.min(100, 100 - deusExMachinaRiskScore))
  const riskLevel: CausalAuditRiskLevel =
    deusExMachinaRiskScore >= 60 ? "high" : deusExMachinaRiskScore >= 25 ? "medium" : "low"

  return {
    sufficiencyScore,
    deusExMachinaRiskScore,
    riskLevel,
    minSetupLeadChapters: minLead,
    totalLinks: graphStore.links.length,
    auditedChapters: chapters,
    chapterAudits,
    unanchoredPayoffs,
    prePlantingSuggestions,
    warnings,
  }
}
