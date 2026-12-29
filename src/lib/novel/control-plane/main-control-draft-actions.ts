// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 主控 drafts 页签的「采纳」动作（F1a）：采纳 seam 的唯一装配点。
 *
 * ## 为什么单独一层
 * 主控不是 agent 工具（`MAIN_CONTROL_TOOLS` 白名单不变），采纳是 UI 动作；但 UI
 * 不能自己再写一份「读草稿 → 写正式章 → 回填记忆」的逻辑——那会变成与
 * `chapter-draft-dock.tsx` 并行的第二套实现，两边语义迟早漂移。
 *
 * 因此这里只做两件事：
 * 1. 把 `draft-manager.acceptChapterDraftWithLifecycle`（与 `ChapterDraftDock` 一致的五态采纳实现）适配成
 *    `acceptDraftAndIngest` 需要的 `(formalChapterPath) => Promise<void>` seam；
 * 2. 把 seam + 目标路径 + 记忆回填串成一次调用（顺序/降级分类仍归
 *    `accept-draft-with-ingest.ts`，本模块不复制）。
 *
 * ## 两步确认不被压缩
 * `confirmed` 由调用方显式传入，且**只允许在用户第二步确认之后传 true**：
 * 第一步（点「采纳」）只展开确认面板并持久化 `confirming` 状态，不写正式章正文；`acceptChapterDraftWithLifecycle` 内部的
 * `if (!input.confirmed) throw` 保持原样生效（draft-manager.ts:538,734）。本模块不提供
 * 任何「自动确认」开关。
 */

import { fileExists, listDirectory, readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { combineAbortSignals, DEFAULT_LLM_REQUEST_TIMEOUT_MS, type streamChat } from "@/lib/llm-client"
import { createManagedStreamChat } from "@/lib/llm-stream"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import {
  acceptDraftAndIngest,
  reviewTrainingRulesInProposals,
  stagePendingTrainingRulesToProposals,
  type AcceptDraftAndIngestResult,
  type AgreementFindingInput,
} from "../chapter/accept-draft-with-ingest"
import { isFinalChapter, isOutlinePage, parseChapterNumber } from "../chapter/chapter-meta"
import { extractChapterNumber, flattenMdFiles } from "../chapter/chapter-utils"
import {
  DEFAULT_BLIND_TRAINING_CHAPTER_CAP,
  DEFAULT_MIN_CHAPTER_CHARS,
  runBlindContinuationTraining,
  type BlindContinuationPredictor,
  type BlindContinuationTrainingInput,
  type BlindTrainingChapterInput,
  type PendingTrainingRuleCandidate,
} from "../pipeline/continuation-training"
import type { EditImpactStores } from "../review/edit-impact-analyzer"
import { acceptChapterDraft, acceptChapterDraftWithLifecycle, formalChapterPathForDraft, readDraftChapterNumber, resolveChapterDraftAdoptionTarget } from "../chapter/draft-manager"
import type { DraftAdoptionGate } from "../lifecycle-types"

export interface CandidateLearnedRuleRecord extends PendingTrainingRuleCandidate {
  readonly ruleText?: string
  readonly rationale?: string
  readonly diffScore?: number
}

export interface PendingTrainingProposalRulesSnapshot {
  readonly proposalPath: string
  readonly status: string
  readonly pendingRules: CandidateLearnedRuleRecord[]
  readonly totalRules: number
}

export interface ListPendingTrainingProposalRulesDeps {
  fileExists?: typeof fileExists
  readFile?: typeof readFile
}

export interface MainControlContinuationTrainingOptIn {
  readonly enabled: boolean
  readonly chapters?: readonly BlindTrainingChapterInput[]
  readonly predictor?: BlindContinuationPredictor
  readonly chapterCap?: number
  readonly splitRatio?: number
  readonly minChapterChars?: number
  readonly minSupport?: number
  /** 可选自定义训练执行回调（严格 Draft-first：仅产 pending 候选，绝不自动晋升）。 */
  readonly run?: (context: {
    readonly projectPath: string
    readonly formalChapterPath: string
    readonly chapterNumber?: number
    readonly llmConfig: LlmConfig
    readonly novelConfig: NovelConfig
    readonly signal?: AbortSignal
  }) => Promise<readonly PendingTrainingRuleCandidate[] | void> | readonly PendingTrainingRuleCandidate[] | void
}

export type MainControlContinuationTrainingOption =
  | BlindContinuationTrainingInput
  | MainControlContinuationTrainingOptIn

/**
 * 主控采纳 seam：默认转调 `acceptChapterDraftWithLifecycle`（与 ChapterDraftDock 一致的五态生命周期实现）。
 *
 * `confirmed` 原样透传，本函数不做任何确认判定——未确认时由 draft-manager 抛错，
 * 正式正文一个字节都不会写。
 */
export function createMainControlAcceptSeam(input: {
  projectPath: string
  draftId: string
  /** 用户第二步确认的结果（第一步只展开面板，不得直接传 true）。 */
  confirmed: boolean
  /** 测试注入点；生产恒为 `acceptChapterDraftWithLifecycle`（完整持久化 `saving` 落盘与失败回滚）。 */
  acceptDraft?: typeof acceptChapterDraft
  /** A01 绑定草稿复核期正文：不一致则 draft-manager 拒绝写入。 */
  expectedDraftContent?: string
}): (formalChapterPath: string) => Promise<void> {
  const acceptDraft = input.acceptDraft ?? acceptChapterDraftWithLifecycle
  return async (formalChapterPath: string) => {
    await acceptDraft({
      projectPath: input.projectPath,
      draftId: input.draftId,
      formalChapterPath,
      confirmed: input.confirmed,
      ...(input.expectedDraftContent !== undefined ? { expectedDraftContent: input.expectedDraftContent } : {}),
    })
  }
}

/** 采纳目标路径（同步解析，与 ChapterDraftDock 同源；gated 时走规范章节文件解析）。 */
export function resolveMainControlDraftTarget(
  projectPath: string,
  chapterName: string,
  selectedFile: string | null = null,
  gated = false,
): string {
  return formalChapterPathForDraft(projectPath, chapterName, selectedFile, gated)
}

export interface MainControlAdoptDraftInput {
  projectPath: string
  draftId: string
  chapterName: string
  /** 用户第二步确认的结果；false 时 accept 通道必然抛错、不写正式正文。 */
  confirmed: boolean
  novelConfig: NovelConfig
  llmConfig: LlmConfig
  selectedFile?: string | null
  signal?: AbortSignal
  /** A01 绑定草稿复核期正文：不一致则 accept 通道拒绝写入。 */
  expectedDraftContent?: string
  /** 确认面板已展示的落点；给了就用它，不按当前 selectedFile 重算。 */
  formalChapterPath?: string
  /** R2-W01：门控草稿元数据；未显式传 formalChapterPath 时经 resolveChapterDraftAdoptionTarget 消除 gated 路径分叉。 */
  adoptionGate?: DraftAdoptionGate
  /** MOD-03 可选：采纳前旧版或初稿正文。 */
  previousContent?: string
  /** MOD-03 可选：本次审稿判官 findings。 */
  reviewFindings?: readonly AgreementFindingInput[]
  /** MOD-03 可选：编辑影响图谱与下游章节清单。 */
  editImpactStores?: EditImpactStores
  /** MOD-03 可选：下游 stale 章节有界重规划上限（默认 5，范围 1–20）。 */
  maxReplanChapters?: number
  /** P1-1 可选：10 章盲续写训练输入或 UI opt-in（仅在确认采纳落盘后暂存 pending 规则至 .novel/post-accept-proposals.json）。 */
  continuationTraining?: MainControlContinuationTrainingOption
}

export interface MainControlAdoptDraftDeps {
  /** 测试注入点；生产恒为 `acceptChapterDraftWithLifecycle`。 */
  acceptDraft?: typeof acceptChapterDraft
  /** 测试注入点；生产恒为 `acceptDraftAndIngest`。 */
  adoptAndIngest?: typeof acceptDraftAndIngest
  /** 测试注入点；生产恒为 `resolveChapterDraftAdoptionTarget`。 */
  resolveTarget?: typeof resolveChapterDraftAdoptionTarget
  /** 测试注入点；生产恒为 `@/commands/fs.listDirectory`。 */
  listDirectory?: typeof listDirectory
  /** 测试注入点；生产恒为 `@/commands/fs.readFile`。 */
  readFile?: typeof readFile
  /** 测试注入点；生产恒为 `@/lib/llm-client.streamChat`。 */
  streamChat?: typeof streamChat
  /** 测试注入点；生产恒为 `stagePendingTrainingRulesToProposals`。 */
  stagePendingTrainingRules?: typeof stagePendingTrainingRulesToProposals
}

function assertValidProjectPath(projectPath: string): string {
  if (typeof projectPath !== "string" || projectPath.includes("\0") || projectPath.trim().length === 0) {
    throw new Error("projectPath 不能为空")
  }
  return projectPath.trim()
}

function isContinuationTrainingOptIn(
  ct: MainControlContinuationTrainingOption | undefined,
): ct is MainControlContinuationTrainingOptIn {
  return Boolean(ct && typeof ct === "object" && "enabled" in ct)
}

function hasExplicitChaptersInput(
  ct: MainControlContinuationTrainingOption | undefined,
): ct is BlindContinuationTrainingInput {
  if (!ct || typeof ct !== "object") return false
  if (isContinuationTrainingOptIn(ct) && ct.enabled === false) return false
  return "chapters" in ct && Array.isArray(ct.chapters) && ct.chapters.length > 0
}

function shouldRunConvenienceTraining(ct: MainControlContinuationTrainingOption | undefined): boolean {
  if (!ct || typeof ct !== "object") return false
  if (isContinuationTrainingOptIn(ct)) return ct.enabled === true
  const opt = ct as Partial<MainControlContinuationTrainingOptIn>
  return typeof opt.run === "function" || typeof opt.predictor === "function"
}

function createLlmContinuationPredictor(
  llmConfig: LlmConfig,
  signal: AbortSignal | undefined,
  runStreamChat: typeof streamChat,
): BlindContinuationPredictor {
  return async (prompt) => {
    if (signal?.aborted) {
      throw new Error("Continuation training aborted")
    }
    let output = ""
    let streamError: Error | null = null
    const timeoutSignal = AbortSignal.timeout(DEFAULT_LLM_REQUEST_TIMEOUT_MS)
    const combinedSignal = combineAbortSignals(signal, timeoutSignal)
    const targetChars = prompt.targetLengthHintChars
    await runStreamChat(
      llmConfig,
      [
        {
          role: "system",
          content: "你是一个小说风格分析助手。请根据给定前文自然续写后续正文，只输出续写正文，不要解释或评价。",
        },
        {
          role: "user",
          content: `请紧接以下前文片段续写约 ${targetChars} 字正文：\n\n${prompt.prefixExcerpt}`,
        },
      ],
      {
        onToken: (tok) => {
          output += tok
        },
        onDone: () => {},
        onError: (err) => {
          streamError = err
        },
      },
      combinedSignal,
    )
    if (streamError) throw streamError
    return output.trim()
  }
}

function sortChapterFilesNumerically<T extends { name: string; path: string }>(files: readonly T[]): T[] {
  return files
    .map((file) => ({
      file,
      chapterNumber: extractChapterNumber(file.name.replace(/\.md$/i, "")),
    }))
    .sort((a, b) => {
      if (a.chapterNumber !== null && b.chapterNumber !== null) {
        return a.chapterNumber !== b.chapterNumber
          ? a.chapterNumber - b.chapterNumber
          : a.file.path.localeCompare(b.file.path)
      }
      if (a.chapterNumber !== null) return 1
      if (b.chapterNumber !== null) return -1
      return a.file.path.localeCompare(b.file.path)
    })
    .map((entry) => entry.file)
}

async function readAcceptedChaptersFromDir(
  dirPath: string,
  minChars: number,
  listDir: typeof listDirectory,
  readText: typeof readFile,
): Promise<BlindTrainingChapterInput[]> {
  let nodes: Awaited<ReturnType<typeof listDirectory>>
  try {
    nodes = await listDir(dirPath)
  } catch (err) {
    logger.warn("main-control-draft-actions", "listDir accepted chapters failed, fallback empty", { dirPath, error: toErrorMessage(err) })
    return []
  }
  const files = flattenMdFiles(nodes)
  if (files.length === 0) return []
  const sortedFiles = sortChapterFilesNumerically(files)
  const candidates = sortedFiles.length > 24 ? sortedFiles.slice(-24) : sortedFiles
  const reads = await Promise.all(
    candidates.map(async (f) => {
      try {
        return { file: f, raw: await readText(f.path) }
      } catch (err) {
        logger.warn("main-control-draft-actions", "readText chapter failed, skipping", { path: f.path, error: toErrorMessage(err) })
        return null
      }
    }),
  )
  const accepted: BlindTrainingChapterInput[] = []
  for (const item of reads) {
    if (!item) continue
    const normalized = item.raw.replace(/^\uFEFF/, "")
    const parsed = parseFrontmatter(normalized)
    if (!parsed.frontmatter || isOutlinePage(parsed.frontmatter) || !isFinalChapter(parsed.frontmatter)) {
      continue
    }
    const chapterNumber =
      parseChapterNumber(parsed.frontmatter.chapter_number)
      ?? extractChapterNumber(item.file.name.replace(/\.md$/i, ""))
    if (chapterNumber === null || !Number.isInteger(chapterNumber) || chapterNumber < 1) {
      continue
    }
    const body = parsed.body.trim()
    if (body.length < minChars) continue
    const title = typeof parsed.frontmatter.title === "string" && parsed.frontmatter.title.trim().length > 0
      ? parsed.frontmatter.title.trim()
      : undefined
    accepted.push({ chapterNumber, ...(title ? { title } : {}), content: body })
  }
  return accepted
}

async function loadLatestAcceptedFormalChapters(
  projectPath: string,
  desiredCount: number,
  minChars: number,
  deps: MainControlAdoptDraftDeps,
): Promise<BlindTrainingChapterInput[]> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const listDir = deps.listDirectory ?? listDirectory
  const readText = deps.readFile ?? readFile
  const byNumber = new Map<number, BlindTrainingChapterInput>()
  for (const ch of await readAcceptedChaptersFromDir(`${pp}/wiki/chapters`, minChars, listDir, readText)) {
    byNumber.set(ch.chapterNumber, ch)
  }
  if (byNumber.size < 2) {
    for (const ch of await readAcceptedChaptersFromDir(`${pp}/QM/chapters`, minChars, listDir, readText)) {
      if (!byNumber.has(ch.chapterNumber)) byNumber.set(ch.chapterNumber, ch)
    }
  }
  const sorted = [...byNumber.values()].sort((a, b) => a.chapterNumber - b.chapterNumber)
  if (sorted.length < 2) return []
  return sorted.slice(-Math.max(2, desiredCount))
}

async function runPostAdoptConvenienceTraining(
  input: MainControlAdoptDraftInput,
  outcome: AcceptDraftAndIngestResult,
  formalChapterPath: string,
  chapterNumber: number | undefined,
  deps: MainControlAdoptDraftDeps,
): Promise<AcceptDraftAndIngestResult> {
  if (input.signal?.aborted) return outcome
  const ct = input.continuationTraining as MainControlContinuationTrainingOptIn
  const stageRules = deps.stagePendingTrainingRules ?? stagePendingTrainingRulesToProposals
  const targetFormalPath = outcome.formalChapterPath || formalChapterPath

  try {
    if (typeof ct.run === "function") {
      const customCandidates = await ct.run({
        projectPath: input.projectPath,
        formalChapterPath: targetFormalPath,
        ...(chapterNumber !== undefined ? { chapterNumber } : {}),
        llmConfig: input.llmConfig,
        novelConfig: input.novelConfig,
        ...(input.signal ? { signal: input.signal } : {}),
      })
      if (!Array.isArray(customCandidates) || customCandidates.length === 0) return outcome
      const pendingOnly = customCandidates.filter(
        (c): c is PendingTrainingRuleCandidate => Boolean(c && typeof c === "object" && c.status === "pending"),
      )
      if (pendingOnly.length === 0) return outcome
      await stageRules(input.projectPath, pendingOnly, {
        formalChapterPath: targetFormalPath,
        ...(chapterNumber !== undefined ? { chapterNumber } : {}),
      })
      return { ...outcome, continuationTrainingRules: pendingOnly }
    }

    const explicitPredictor = ct.predictor
    if (!explicitPredictor && !hasUsableLlm(input.llmConfig)) return outcome
    const minChars = Math.max(8, Math.floor(ct.minChapterChars ?? DEFAULT_MIN_CHAPTER_CHARS))
    const desiredCap = ct.chapterCap !== undefined
      ? Math.min(DEFAULT_BLIND_TRAINING_CHAPTER_CAP, Math.max(1, Math.floor(ct.chapterCap)))
      : 2
    const chapters = await loadLatestAcceptedFormalChapters(input.projectPath, desiredCap, minChars, deps)
    if (chapters.length < 2 || input.signal?.aborted) return outcome

    const predictor = explicitPredictor ?? createLlmContinuationPredictor(
      input.llmConfig,
      input.signal,
      deps.streamChat ?? createManagedStreamChat("MainControlContinuationTraining"),
    )
    const trained = await runBlindContinuationTraining({
      chapters,
      predictor,
      chapterCap: desiredCap,
      ...(ct.splitRatio !== undefined ? { splitRatio: ct.splitRatio } : {}),
      ...(ct.minChapterChars !== undefined ? { minChapterChars: ct.minChapterChars } : {}),
      ...(ct.minSupport !== undefined ? { minSupport: ct.minSupport } : {}),
    })
    if (input.signal?.aborted || trained.candidates.length === 0) return outcome
    await stageRules(input.projectPath, trained.candidates, {
      formalChapterPath: targetFormalPath,
      ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    })
    return { ...outcome, continuationTrainingRules: trained.candidates }
  } catch (err) {
    logger.warn("MainControl", "Post-accept convenience continuation training failed (non-fatal)", {
      error: toErrorMessage(err),
    })
    return outcome
  }
}

/**
 * 采纳主控草稿并（按设置）回填记忆。
 *
 * accept 抛错原样上抛（调用方按「采纳失败」呈现，不得降级成「回填失败」）。
 */
export async function adoptMainControlDraft(
  input: MainControlAdoptDraftInput,
  deps: MainControlAdoptDraftDeps = {},
): Promise<AcceptDraftAndIngestResult> {
  const adoptAndIngest = deps.adoptAndIngest ?? acceptDraftAndIngest
  const resolveTarget = deps.resolveTarget ?? resolveChapterDraftAdoptionTarget
  const formalChapterPath = input.formalChapterPath ?? await resolveTarget(
    input.projectPath,
    { chapterName: input.chapterName, adoptionGate: input.adoptionGate },
    input.selectedFile ?? null,
  )
  const chapterNumber = readDraftChapterNumber(input.chapterName)
  const explicitTraining = hasExplicitChaptersInput(input.continuationTraining) && !isContinuationTrainingOptIn(input.continuationTraining)
    ? input.continuationTraining
    : isContinuationTrainingOptIn(input.continuationTraining)
      && input.continuationTraining.enabled !== false
      && Array.isArray(input.continuationTraining.chapters)
      && input.continuationTraining.chapters.length > 0
      && typeof input.continuationTraining.run !== "function"
      ? {
          chapters: input.continuationTraining.chapters,
          ...(input.continuationTraining.predictor ? { predictor: input.continuationTraining.predictor } : {}),
          ...(input.continuationTraining.chapterCap !== undefined ? { chapterCap: input.continuationTraining.chapterCap } : {}),
          ...(input.continuationTraining.splitRatio !== undefined ? { splitRatio: input.continuationTraining.splitRatio } : {}),
          ...(input.continuationTraining.minChapterChars !== undefined ? { minChapterChars: input.continuationTraining.minChapterChars } : {}),
          ...(input.continuationTraining.minSupport !== undefined ? { minSupport: input.continuationTraining.minSupport } : {}),
        }
      : undefined

  const outcome = await adoptAndIngest({
    projectPath: input.projectPath,
    formalChapterPath,
    draftId: input.draftId,
    chapterName: input.chapterName,
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    ...(input.previousContent !== undefined ? { previousContent: input.previousContent } : {}),
    ...(input.reviewFindings !== undefined ? { reviewFindings: input.reviewFindings } : {}),
    ...(input.editImpactStores !== undefined ? { editImpactStores: input.editImpactStores } : {}),
    ...(input.maxReplanChapters !== undefined ? { maxReplanChapters: input.maxReplanChapters } : {}),
    ...(explicitTraining !== undefined ? { continuationTraining: explicitTraining } : {}),
    accept: createMainControlAcceptSeam({
      projectPath: input.projectPath,
      draftId: input.draftId,
      confirmed: input.confirmed,
      acceptDraft: deps.acceptDraft,
      ...(input.expectedDraftContent !== undefined ? { expectedDraftContent: input.expectedDraftContent } : {}),
    }),
    novelConfig: input.novelConfig,
    llmConfig: input.llmConfig,
    signal: input.signal,
  })

  if (explicitTraining === undefined && shouldRunConvenienceTraining(input.continuationTraining)) {
    return runPostAdoptConvenienceTraining(input, outcome, formalChapterPath, chapterNumber, deps)
  }
  return outcome
}

/**
 * 只读列出 `.novel/post-accept-proposals.json` 中的待审（`status === "pending"`）盲续写训练规则。
 * 绝不写入 `.novel/`；文件缺失或损坏时安全返回空默认值。
 */
export async function listPendingTrainingProposalRules(
  projectPath: string,
  deps: ListPendingTrainingProposalRulesDeps = {},
): Promise<PendingTrainingProposalRulesSnapshot> {
  const cleanPath = assertValidProjectPath(projectPath)
  const pp = normalizePath(cleanPath).replace(/\/+$/, "")
  const proposalPath = `${pp}/.novel/post-accept-proposals.json`
  const checkExists = deps.fileExists ?? fileExists
  const readText = deps.readFile ?? readFile
  const emptySnapshot: PendingTrainingProposalRulesSnapshot = {
    proposalPath,
    status: "empty",
    pendingRules: [],
    totalRules: 0,
  }

  const exists = await checkExists(proposalPath).catch((err) => { logger.warn("main-control-draft-actions", "checkExists post-accept-proposals failed, fallback false", { proposalPath, error: toErrorMessage(err) }); return false })
  if (!exists) return emptySnapshot

  let raw: string
  try {
    raw = await readText(proposalPath)
  } catch (err) {
    logger.warn("main-control-draft-actions", "readText post-accept-proposals failed, fallback empty", { proposalPath, error: toErrorMessage(err) })
    return emptySnapshot
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""))
  } catch (err) {
    logger.warn("main-control-draft-actions", "parse post-accept-proposals JSON failed, fallback empty", { proposalPath, error: toErrorMessage(err) })
    return emptySnapshot
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { entries?: unknown }).entries)) {
    return emptySnapshot
  }

  const pendingRules: CandidateLearnedRuleRecord[] = []
  let totalRules = 0
  for (const entry of (parsed as { entries: unknown[] }).entries) {
    if (!entry || typeof entry !== "object") continue
    const rules = (entry as { continuationTrainingRules?: unknown }).continuationTrainingRules
    if (!Array.isArray(rules)) continue
    for (const item of rules) {
      if (!item || typeof item !== "object") continue
      const rec = item as Record<string, unknown>
      if (typeof rec.id !== "string" || rec.id.trim().length === 0) continue
      totalRules += 1
      if (rec.status === "pending") {
        pendingRules.push(item as CandidateLearnedRuleRecord)
      }
    }
  }

  const status = pendingRules.length > 0 ? "pending_review" : totalRules > 0 ? "reviewed" : "empty"
  return { proposalPath, status, pendingRules, totalRules }
}

export interface ReviewPendingTrainingProposalRulesInput {
  projectPath: string
  /** 作者显式确认标志；非 `true` 时拒绝写入（未确认前严禁晋升规则）。 */
  confirmed: boolean
  acceptIds?: readonly string[]
  rejectIds?: readonly string[]
  rejectionReason?: string
}

export interface ReviewPendingTrainingProposalRulesDeps {
  /** 测试注入点；生产恒为 `reviewTrainingRulesInProposals`。 */
  reviewTrainingRules?: typeof reviewTrainingRulesInProposals
}

function normalizeDecisionIds(ids: readonly string[] | undefined, fieldName: string): string[] {
  if (ids === undefined) return []
  if (!Array.isArray(ids)) {
    throw new Error(`${fieldName} 必须是字符串数组`)
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of ids) {
    if (typeof raw !== "string" || raw.includes("\0") || raw.trim().length === 0) {
      throw new Error(`${fieldName} 包含非法规则 ID`)
    }
    const id = raw.trim()
    if (!seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

/**
 * 显式人工审阅 `.novel/post-accept-proposals.json` 中的待审续写训练规则（accept/reject 确认）。
 * 严格校验 `projectPath` 与裁决列表合法性，严禁未经确认或冲突裁决直接晋升规则。
 */
export async function reviewPendingTrainingProposalRules(
  input: ReviewPendingTrainingProposalRulesInput,
  deps: ReviewPendingTrainingProposalRulesDeps = {},
): ReturnType<typeof reviewTrainingRulesInProposals> {
  if (input.confirmed !== true) {
    throw new Error("审阅待审训练规则必须先经作者显式确认")
  }
  const cleanProjectPath = assertValidProjectPath(input.projectPath)
  if (input.rejectionReason !== undefined && (typeof input.rejectionReason !== "string" || input.rejectionReason.includes("\0"))) {
    throw new Error("rejectionReason 格式非法")
  }
  const acceptIds = normalizeDecisionIds(input.acceptIds, "acceptIds")
  const rejectIds = normalizeDecisionIds(input.rejectIds, "rejectIds")
  if (acceptIds.length === 0 && rejectIds.length === 0) {
    throw new Error("acceptIds 与 rejectIds 不能同时为空")
  }
  const acceptSet = new Set(acceptIds)
  const overlap = rejectIds.filter((id) => acceptSet.has(id))
  if (overlap.length > 0) {
    throw new Error(`同一规则 ID 不能同时出现在采纳与拒绝列表中: ${overlap.join(", ")}`)
  }
  const reviewTrainingRules = deps.reviewTrainingRules ?? reviewTrainingRulesInProposals
  return reviewTrainingRules(cleanProjectPath, {
    acceptIds,
    rejectIds,
    ...(input.rejectionReason !== undefined ? { rejectionReason: input.rejectionReason } : {}),
  })
}
