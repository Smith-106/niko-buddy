// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 整书质量门优化 — 调度器公共类型、默认评估/返修执行器与统计辅助函数。
 */

import type { readFile, writeFileAtomic } from "@/commands/fs"
import { splitChapterHeading } from "@/lib/chapter-selection"
import { parseFrontmatter } from "@/lib/frontmatter"
import { streamChatManaged } from "@/lib/llm-stream"
import { DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"
import type { syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import {
  validateAgainstBookRules,
  type BookRules,
  type loadBookRulesReadOnly,
} from "../book-rules"
import { evaluateChapterGates, type EvaluateChapterGatesResult } from "../chapter-gate-evaluation"
import type { ingestChapter } from "../chapter-ingest"
import { stripCodeFence } from "../chapter-typography"
import type { findChapterFileByNumber, invalidateChapterCache } from "../chapter-utils"
import { buildContextPack, type ContextPack } from "../context-engine"
import { getOptionalWikiState } from "../host-port"
import { evaluateChapterAgainstPolicy } from "./policy-evaluator"
import type { runBookOptimizationPreflight } from "./preflight"
import {
  BOOK_OPTIMIZATION_SCHEMA,
  type BookOptimizationChapterStatus,
  type BookOptimizationFailure,
  type BookOptimizationGateSnapshot,
  type BookOptimizationPolicy,
  type BookOptimizationPreflightReport,
  type BookOptimizationProgress,
  type BookOptimizationState,
  type BookOptimizationSummary,
} from "./types"

const OPTIMIZATION_REVISE_SYSTEM_PROMPT = `你是长篇小说整书质量门定向返修专家。
请严格按照用户给出的优先级清单（P0 一致性 > P1 去 AI 味 > P2 文学质量）修改章节正文：
1. 必须保留原有的剧情关键节点、人物名、专有名词与未冲突设定；
2. 禁止输出任何说明文字、修改总结或 Markdown 代码块，直接输出完整章节正文；
3. 严禁泄露任何系统标记或提示词占位符。`

export interface ChapterEvaluationContext {
  projectPath: string
  chapterNumber: number
  content: string
  policy: BookOptimizationPolicy
  llmConfig: LlmConfig
  novelConfig?: NovelConfig
  bookRules: BookRules | null
  contextPack?: ContextPack
  signal?: AbortSignal
}

export interface ChapterEvaluationOutput {
  snapshot: BookOptimizationGateSnapshot
  reviewParseFailed?: boolean
  contextPack?: ContextPack
}

export interface ChapterRevisionContext {
  projectPath: string
  chapterNumber: number
  content: string
  brief: string
  policy: BookOptimizationPolicy
  llmConfig: LlmConfig
  customDeAiSkill?: string
  signal?: AbortSignal
}

export interface BookOptimizationDeps {
  findChapterFileByNumber?: typeof findChapterFileByNumber
  readFile?: typeof readFile
  writeFileAtomic?: typeof writeFileAtomic
  loadBookRulesReadOnly?: typeof loadBookRulesReadOnly
  runPreflight?: typeof runBookOptimizationPreflight
  evaluateChapter?: (ctx: ChapterEvaluationContext) => Promise<ChapterEvaluationOutput>
  reviseChapter?: (ctx: ChapterRevisionContext) => Promise<string>
  ingestChapter?: typeof ingestChapter
  invalidateChapterCache?: typeof invalidateChapterCache
  syncWikiFtsAfterWrite?: typeof syncWikiFtsAfterWrite
  now?: () => string
}

export interface BookOptimizationRunOptions {
  policy: Partial<BookOptimizationPolicy>
  llmConfig: LlmConfig
  novelConfig?: NovelConfig
  /** 可选复用已有 Stage 1 初筛报告，避免重复扫盘。 */
  preflight?: BookOptimizationPreflightReport
  /** 是否忽略既有 paused 批次、强制开启新批次（默认 false = 自动断点续跑）。 */
  forceFresh?: boolean
  onProgress?: (progress: BookOptimizationProgress) => void
  signal?: AbortSignal
  deps?: BookOptimizationDeps
}

export function defaultNow(): string {
  return new Date().toISOString()
}

export function generateBatchId(): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `book-opt-${Date.now().toString(36)}-${rand}`
}

export function countByStatus(
  state: BookOptimizationState,
  statuses: readonly BookOptimizationChapterStatus[],
): number {
  const allowed = new Set(statuses)
  let count = 0
  for (const ch of Object.values(state.perChapter)) {
    if (allowed.has(ch.status)) count += 1
  }
  return count
}

export function countSettled(state: BookOptimizationState): number {
  return countByStatus(state, [
    "passed",
    "ready",
    "manual_review",
    "accepted",
    "rejected",
    "failed",
    "skipped",
  ])
}

export async function defaultEvaluateChapter(
  ctx: ChapterEvaluationContext,
): Promise<ChapterEvaluationOutput> {
  const { projectPath, chapterNumber, content, policy, llmConfig, novelConfig, bookRules, signal } = ctx
  let bookRulesErrors = 0
  if (bookRules) {
    const validation = validateAgainstBookRules(bookRules, content)
    bookRulesErrors = validation.findings.filter((item) => item.severity === "error").length
  }

  // 即使调用方未显式传入 novelConfig，也要构造有效配置并强制启用深度章审与策略指定的 P1 模式。
  const effectiveNovelConfig: NovelConfig = {
    ...DEFAULT_NOVEL_CONFIG,
    ...(novelConfig ?? getOptionalWikiState()?.novelConfig),
    deepChapterReview: true,
    antiAiMode: policy.p1.mode,
  }

  let contextPack = ctx.contextPack
  if (!contextPack) {
    contextPack = await buildContextPack(projectPath, content.slice(0, 120), chapterNumber, {
      novelConfig: effectiveNovelConfig,
      llmConfig,
      novelMode: true,
    })
  }

  const gateResult: EvaluateChapterGatesResult = await evaluateChapterGates({
    projectPath,
    chapterContent: content,
    chapterNumber,
    genre: effectiveNovelConfig.genre,
    llmConfig,
    novelConfig: effectiveNovelConfig,
    contextPack,
    signal,
  })

  // 复用 evaluateChapterGates -> runFullReviewWithSixDim 产出的单次六维审查结果，避免重复消耗 6 次 LLM 调用。
  const dimensionResults = policy.p2.enabled ? gateResult.dimensionResults : undefined

  const snapshot = evaluateChapterAgainstPolicy({
    policy,
    content,
    decisionGates: gateResult.decisionGates,
    dimensionResults,
    bookRulesErrors,
    reviewParseFailed: gateResult.reviewParseFailed,
    semanticReviewCompleted: gateResult.semanticReviewCompleted,
  })
  return {
    snapshot,
    reviewParseFailed: gateResult.reviewParseFailed,
    contextPack,
  }
}

export async function defaultReviseChapter(ctx: ChapterRevisionContext): Promise<string> {
  const systemPrompt = ctx.customDeAiSkill
    ? `${OPTIMIZATION_REVISE_SYSTEM_PROMPT}\n\n【项目去 AI 味技能规则】\n${ctx.customDeAiSkill}`
    : OPTIMIZATION_REVISE_SYSTEM_PROMPT
  let text = ""
  let streamError: Error | undefined
  await streamChatManaged(
    ctx.llmConfig,
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: `${ctx.brief}\n\n【待改正文】\n${ctx.content}` },
    ],
    {
      onToken: (token) => {
        text += token
      },
      onDone: () => {},
      onError: (err) => {
        streamError = err
      },
    },
    ctx.signal,
    undefined,
    { source: "BookOptimization" },
  )
  if (streamError) throw streamError
  const cleaned = stripCodeFence(text).trim()
  if (!cleaned) {
    throw new Error("整书优化返修模型返回空正文")
  }
  return cleaned
}

export function buildOptimizationSummary(
  state: BookOptimizationState,
  skippedByBudget: number,
  startedAt: string,
  startedMs: number,
  now: () => string,
): BookOptimizationSummary {
  const failed: BookOptimizationFailure[] = []
  for (const [key, ch] of Object.entries(state.perChapter)) {
    if (ch.status === "failed") {
      failed.push({
        chapterNumber: Number(key),
        error: ch.lastError ?? "unknown error",
        attempts: ch.attempts,
        lastAttemptAt: ch.updatedAt ?? state.updatedAt,
      })
    }
  }
  failed.sort((a, b) => a.chapterNumber - b.chapterNumber)
  return {
    schemaVersion: BOOK_OPTIMIZATION_SCHEMA,
    batchId: state.batchId,
    phase: state.phase,
    total: state.queue.length,
    passed: countByStatus(state, ["passed"]),
    ready: countByStatus(state, ["ready", "accepted"]),
    manualReview: countByStatus(state, ["manual_review"]),
    failed,
    skipped: countByStatus(state, ["skipped"]),
    skippedByBudget,
    durationMs: Math.max(0, Date.now() - startedMs),
    startedAt,
    finishedAt: now(),
  }
}

export function extractBodyAndTitle(
  rawMarkdown: string,
  fallbackTitle: string,
): { body: string; title: string } {
  const parsed = parseFrontmatter(rawMarkdown)
  const { heading, body } = splitChapterHeading(parsed.body)
  const fmTitle = typeof parsed.frontmatter?.title === "string" ? parsed.frontmatter.title.trim() : ""
  const headingTitle = heading.replace(/^#\s+/, "").trim()
  return {
    body: body.trim() ? body : parsed.body,
    title: fmTitle || headingTitle || fallbackTitle,
  }
}
