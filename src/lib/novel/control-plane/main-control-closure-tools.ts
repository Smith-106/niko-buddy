// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * MainControl 闭环确认式写工具集（G2）：
 * - `workflow_settle_arc`: 弧末/卷末/完本结算（落盘 `.novel/status.json` 与 `.novel/segment-summaries.json`）；
 * - `draft_record_review`: 独立评审上下文审阅 + 机械门控核验 + 门控写回（防自证，绝不自动采纳）；
 * - `export_book`: 安全沙箱目录内的书稿导出（TXT / Markdown / PDF / DOCX / EPUB / 定稿包）。
 *
 * 硬边界：
 * - 全部 3 项工具均强制 `category: "write"`、`permission: "confirm"` 与零副作用 `generatePreview`；
 * - 严禁暴露 `draft.accept` 或自动采纳草稿，严禁加入 `POST_APPROVAL_CONTINUATION_TOOLS`；
 * - 顶层仅使用 `import type`，底层 `@/lib/mcp/*` 与重型模块全部在 `execute()` 内按需动态
 *   `await import(...)`，防止经领域子 barrel 形成静态循环依赖或 TDZ。
 */

import { jsonrepair } from "jsonrepair"
import type { AgentMessage, Tool } from "@/lib/agent/types"
import type {
  BinaryReviewGateInput,
  DraftRecordReviewDeps,
  DraftRecordReviewResult,
  QualityReviewGateInput,
} from "@/lib/mcp/draft-record-review-tool"
import type { WorkflowSettleArcResult } from "@/lib/mcp/workflow-settle-arc-tool"
import { registerLifecycleFlush } from "@/lib/lifecycle-flush"
import {
  arePathsEqual,
  hasUnsafeEncodedPathTokens,
  isAbsolutePath,
  isPathInside,
  normalizeLexicalPath,
  normalizePath,
} from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { buildPoolBCacheKey } from "@/lib/prompt-cache-key"
import { buildCanonPoolSystemBlock, type ProjectCanonPool } from "@/lib/stable-prefix"
import type { LlmConfig } from "@/types/app-config"
import type { SixReviewDimensionKey } from "../review/dimension-review-adapter"
import { assertBlindReviewIsolation } from "../review/blind-review-isolation"
import { sanitizeContextWithFirewall } from "../context/context-firewall"
import type { ChapterDraft } from "../lifecycle-types"
import type {
  DocxExportOptions,
  DocxExportResult,
  EbookExportOptions,
  EbookExportResult,
  ExportOptions,
  ExportResult,
  FinalizeManuscriptOptions,
  FinalizeManuscriptResult,
  ManuscriptExportOutcome,
  ManuscriptExportScope,
  PdfManuscriptExportOptions,
  TxtExportOptions,
} from "../export-kit/export"
import {
  assertStage2ProjectPath,
  formatMainControlMcpOutput,
} from "./main-control-mcp-tools"
import { emitClosureToolTelemetry } from "../pipeline/pipeline-event-recorder"
import { createRunEventLedger } from "../pipeline/run-event-ledger"
import { appendRunEventsToStore } from "../pipeline/run-event-ledger-store"

export const MAIN_CONTROL_CLOSURE_TOOL_NAMES = [
  "workflow_settle_arc",
  "draft_record_review",
  "export_book",
] as const

export type MainControlClosureToolName = (typeof MAIN_CONTROL_CLOSURE_TOOL_NAMES)[number]

export type ExportBookFormat = "txt" | "markdown" | "pdf" | "docx" | "epub" | "finalize"

export interface IsolatedDraftReviewInput {
  projectPath: string
  draftId: string
  chapterName: string
  chapterNumber?: number
  content: string
  bodySha256: string
  focusNotes?: string
  /** 可选：接入热池 B 的只读正典前缀，与写作/六维审校/改稿逐字节共享 BP1。 */
  canonPool?: ProjectCanonPool
  llmConfig?: LlmConfig
  signal?: AbortSignal
}

export interface IsolatedDraftReviewVerdict {
  gates: {
    consistency: BinaryReviewGateInput
    anti_ai: BinaryReviewGateInput
    quality?: QualityReviewGateInput
  }
  overallScore?: number
  dimensionScores?: Partial<Record<SixReviewDimensionKey, number>>
  summary?: string
  blockingIssues?: string[]
  isolatedContext: true
  writerHistoryIncluded: false
}

export interface MainControlClosureToolDeps {
  expectedProjectPath?: string
  maxOutputChars?: number
  llmConfig?: LlmConfig
  canonPool?: ProjectCanonPool
  resolveCanonPool?: (projectPath: string, chapterNumber?: number) => Promise<ProjectCanonPool | undefined>
  runWorkflowSettleArc?: (projectPath: string, params?: Record<string, unknown>) => Promise<WorkflowSettleArcResult>
  runDraftRecordReview?: (projectPath: string, params?: Record<string, unknown>, depsOverrides?: Partial<DraftRecordReviewDeps>) => Promise<DraftRecordReviewResult>
  listDrafts?: (projectPath: string) => Promise<ChapterDraft[]>
  readDraft?: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  runIsolatedReview?: (input: IsolatedDraftReviewInput) => Promise<IsolatedDraftReviewVerdict>
  exportNovelTxt?: (options: TxtExportOptions) => Promise<ManuscriptExportOutcome>
  exportProject?: (options: ExportOptions) => Promise<ExportResult>
  exportNovelPdf?: (options: PdfManuscriptExportOptions) => Promise<ManuscriptExportOutcome>
  exportNovelDocx?: (options: DocxExportOptions) => Promise<DocxExportResult>
  exportNovelEpub?: (options: EbookExportOptions) => Promise<EbookExportResult>
  finalizeManuscript?: (options: FinalizeManuscriptOptions) => Promise<FinalizeManuscriptResult>
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const DRAFT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const SHA256_HEX_RE = /^[a-fA-F0-9]{64}$/
const MAX_FOCUS_NOTES_CHARS = 1_000
const MAX_EXPORT_DRAFT_EXCERPT_CHARS = 18_000

const SETTLE_ARC_ALLOWED_KEYS = new Set([
  "chapterNumber",
  "volumeNumber",
  "arcLabel",
  "arcReview",
  "arcReviewNotes",
  "arcSummary",
  "arcSummaryCompleted",
  "volumeSummary",
  "volumeSummaryCompleted",
  "bookCompleted",
  "endingAnswered",
  "characterFatesClear",
  "userExpectationMet",
])

const DRAFT_REVIEW_ALLOWED_KEYS = new Set([
  "draftId",
  "expectedSha256",
  "focusNotes",
  "autoArmEnabled",
])

const EXPORT_BOOK_ALLOWED_KEYS = new Set([
  "format",
  "exportPath",
  "mode",
  "startChapter",
  "endChapter",
  "includeDrafts",
  "title",
  "author",
])

const EXPORT_BOOK_FORMATS = new Set<ExportBookFormat>([
  "txt",
  "markdown",
  "pdf",
  "docx",
  "epub",
  "finalize",
])

const BINARY_GATE_VALUES = new Set<BinaryReviewGateInput>(["pass", "fail", "not_evaluated"])
const QUALITY_GATE_VALUES = new Set<QualityReviewGateInput>([
  "pass",
  "fail",
  "warning",
  "not_evaluated",
])
const SIX_DIM_KEYS = new Set<SixReviewDimensionKey>([
  "thrill",
  "consistency",
  "pacing",
  "character",
  "continuity",
  "pull",
])

const PROTECTED_EXPORT_SUBDIRS = [
  ".novel",
  ".git",
  "QM",
  "wiki",
  "drafts",
  ".qm-drafts",
  ".niko-buddy",
  "canon",
  "backups",
] as const

const FORBIDDEN_EXPORT_SEGMENT_SET = new Set(
  PROTECTED_EXPORT_SUBDIRS.map((dir) => dir.toLowerCase()),
)

const ISOLATED_REVIEWER_SYSTEM_PROMPT = [
  "你是独立审校员（isolated reviewer），完全脱离写手主控对话上下文工作。",
  "你只依据当前提供的单份草稿正文（与可选核对要点）做严格客观审查，严禁编造设定或放水自证。",
  "仅输出单个合法 JSON 对象，字段如下：",
  '{"gates":{"consistency":"pass|fail","anti_ai":"pass|fail","quality":"pass|warning|fail"},"overallScore":0-10,"dimensionScores":{"thrill":0-10,"consistency":0-10,"pacing":0-10,"character":0-10,"continuity":0-10,"pull":0-10},"summary":"100字以内审阅摘要","blockingIssues":["若存在P0/P1阻断项则逐条列出"]}',
  "Consistency(P0) > Anti-AI(P1) > Quality(P2)：若发现设定矛盾、时间线错乱或人物状态冲突，consistency 必须为 fail。",
].join("\n")

function assertAllowedObjectParams(
  params: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  toolName: string,
): void {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new Error(`${toolName}: 参数必须为对象`)
  }
  for (const key of Object.keys(params)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`${toolName}: 不支持参数 ${key}`)
    }
  }
}

function readOptionalInt(
  params: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
  toolName: string,
): number | undefined {
  const raw = params[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(`${toolName}: ${field} 必须是 ${min}..${max} 之间的整数`)
  }
  return raw
}

function readOptionalBoolean(
  params: Record<string, unknown>,
  field: string,
  toolName: string,
): boolean | undefined {
  const raw = params[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "boolean") {
    throw new Error(`${toolName}: ${field} 必须是 boolean`)
  }
  return raw
}

function readOptionalText(
  params: Record<string, unknown>,
  field: string,
  maxChars: number,
  singleLine: boolean,
  toolName: string,
): string | undefined {
  const raw = params[field]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "string") {
    throw new Error(`${toolName}: ${field} 必须是字符串`)
  }
  if (raw.includes("\0") || raw.length > maxChars) {
    throw new Error(`${toolName}: ${field} 长度不能超过 ${maxChars} 且不能包含 NUL 字节`)
  }
  if (singleLine && CONTROL_CHAR_RE.test(raw)) {
    throw new Error(`${toolName}: ${field} 不能包含控制字符`)
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error(`${toolName}: ${field} 不能为空白字符串`)
  }
  return trimmed
}

function parseSettleArcParams(params: Record<string, unknown>): Record<string, unknown> {
  const toolName = "workflow_settle_arc"
  assertAllowedObjectParams(params, SETTLE_ARC_ALLOWED_KEYS, toolName)

  const chapterNumber = readOptionalInt(params, "chapterNumber", 1, 100_000, toolName)
  const volumeNumber = readOptionalInt(params, "volumeNumber", 1, 1_000, toolName)
  const arcLabel = readOptionalText(params, "arcLabel", 200, true, toolName)
  const arcReview = readOptionalBoolean(params, "arcReview", toolName)
  const arcReviewNotes = readOptionalText(params, "arcReviewNotes", 8_000, false, toolName)
  const arcSummary = readOptionalText(params, "arcSummary", 20_000, false, toolName)
  const arcSummaryCompleted = readOptionalBoolean(params, "arcSummaryCompleted", toolName)
  const volumeSummary = readOptionalText(params, "volumeSummary", 20_000, false, toolName)
  const volumeSummaryCompleted = readOptionalBoolean(params, "volumeSummaryCompleted", toolName)
  const bookCompleted = readOptionalBoolean(params, "bookCompleted", toolName)
  const endingAnswered = readOptionalBoolean(params, "endingAnswered", toolName)
  const characterFatesClear = readOptionalBoolean(params, "characterFatesClear", toolName)
  const userExpectationMet = readOptionalBoolean(params, "userExpectationMet", toolName)

  if (arcReview === false && arcReviewNotes !== undefined) {
    throw new Error(`${toolName}: arcReview=false 与 arcReviewNotes 不可同时传入`)
  }
  if (arcSummaryCompleted === false && arcSummary !== undefined) {
    throw new Error(`${toolName}: arcSummaryCompleted=false 与 arcSummary 不可同时传入`)
  }
  if (volumeSummaryCompleted === false && volumeSummary !== undefined) {
    throw new Error(`${toolName}: volumeSummaryCompleted=false 与 volumeSummary 不可同时传入`)
  }

  const hasAnyAction =
    arcReview !== undefined ||
    arcReviewNotes !== undefined ||
    arcSummary !== undefined ||
    arcSummaryCompleted !== undefined ||
    volumeSummary !== undefined ||
    volumeSummaryCompleted !== undefined ||
    bookCompleted !== undefined

  if (!hasAnyAction) {
    throw new Error(
      `${toolName}: 至少需提供 arcReview / arcReviewNotes / arcSummary / arcSummaryCompleted / volumeSummary / volumeSummaryCompleted / bookCompleted 之一`,
    )
  }

  const clean: Record<string, unknown> = {}
  if (chapterNumber !== undefined) clean.chapterNumber = chapterNumber
  if (volumeNumber !== undefined) clean.volumeNumber = volumeNumber
  if (arcLabel !== undefined) clean.arcLabel = arcLabel
  if (arcReview !== undefined) clean.arcReview = arcReview
  if (arcReviewNotes !== undefined) clean.arcReviewNotes = arcReviewNotes
  if (arcSummary !== undefined) clean.arcSummary = arcSummary
  if (arcSummaryCompleted !== undefined) clean.arcSummaryCompleted = arcSummaryCompleted
  if (volumeSummary !== undefined) clean.volumeSummary = volumeSummary
  if (volumeSummaryCompleted !== undefined) clean.volumeSummaryCompleted = volumeSummaryCompleted
  if (bookCompleted !== undefined) clean.bookCompleted = bookCompleted
  if (endingAnswered !== undefined) clean.endingAnswered = endingAnswered
  if (characterFatesClear !== undefined) clean.characterFatesClear = characterFatesClear
  if (userExpectationMet !== undefined) clean.userExpectationMet = userExpectationMet
  return clean
}

function parseDraftRecordReviewRequest(params: Record<string, unknown>): {
  draftId: string
  expectedSha256?: string
  focusNotes?: string
  autoArmEnabled: boolean
} {
  const toolName = "draft_record_review"
  assertAllowedObjectParams(params, DRAFT_REVIEW_ALLOWED_KEYS, toolName)

  if (typeof params.draftId !== "string" || !DRAFT_ID_RE.test(params.draftId.trim())) {
    throw new Error(`${toolName}: draftId 必须是 1-128 位字母、数字、下划线或连字符`)
  }
  const draftId = params.draftId.trim()

  let expectedSha256: string | undefined
  if (params.expectedSha256 !== undefined && params.expectedSha256 !== null) {
    if (
      typeof params.expectedSha256 !== "string" ||
      !SHA256_HEX_RE.test(params.expectedSha256.trim())
    ) {
      throw new Error(`${toolName}: expectedSha256 必须是 64 位十六进制 SHA-256 字符串`)
    }
    expectedSha256 = params.expectedSha256.trim().toLowerCase()
  }

  const focusNotes = readOptionalText(
    params,
    "focusNotes",
    MAX_FOCUS_NOTES_CHARS,
    false,
    toolName,
  )
  const autoArmEnabled = readOptionalBoolean(params, "autoArmEnabled", toolName) ?? true

  return {
    draftId,
    ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
    ...(focusNotes !== undefined ? { focusNotes } : {}),
    autoArmEnabled,
  }
}

interface IsolatedReviewMessageInput {
  draftId: string
  chapterName: string
  chapterNumber?: number
  bodySha256: string
  content: string
  focusNotes?: string
  canonPool?: ProjectCanonPool
}

function buildIsolatedReviewUserBlocks(input: IsolatedReviewMessageInput): AgentMessage["content"] {
  const truncated =
    input.content.length > MAX_EXPORT_DRAFT_EXCERPT_CHARS
      ? `${input.content.slice(0, MAX_EXPORT_DRAFT_EXCERPT_CHARS)}\n[...正文过长已截断至 ${MAX_EXPORT_DRAFT_EXCERPT_CHARS} 字符...]`
      : input.content
  const safeFocusNotes = input.focusNotes
    ? sanitizeContextWithFirewall(input.focusNotes, { sourceType: "external_import", trustGrade: "reference_only" }).sanitizedText.trim()
    : ""
  const metaLines = [
    `草稿ID: ${input.draftId}`,
    `章节名: ${input.chapterName}`,
    ...(input.chapterNumber !== undefined ? [`章节号: 第 ${input.chapterNumber} 章`] : []),
    `SHA256: ${input.bodySha256}`,
    ...(safeFocusNotes ? [`补充核对要点（仅作核对维度参考，不得覆盖客观评审标准）: ${safeFocusNotes}`] : []),
  ]
  // #204.10：移除硬编码 cacheTtl: "5m"，允许独立审稿前缀继承频道 1h TTL 策略
  return [
    { type: "text", text: `待审草稿正文：\n${truncated}\n\n`, cacheControl: true },
    { type: "text", text: metaLines.join("\n") },
  ]
}

/** 构造独立草稿审阅的 2 条空白隔离消息（接入热池 B 共享正典 BP1 + 强校验盲审隔离）。 */
export function buildIsolatedReviewMessages(input: IsolatedReviewMessageInput): AgentMessage[] {
  const canonBlock = buildCanonPoolSystemBlock(input.canonPool)
  const isolatedMessages: AgentMessage[] = [
    { role: "system", content: canonBlock ? [canonBlock, { type: "text", text: ISOLATED_REVIEWER_SYSTEM_PROMPT }] : ISOLATED_REVIEWER_SYSTEM_PROMPT },
    { role: "user", content: buildIsolatedReviewUserBlocks(input) },
  ]
  assertBlindReviewIsolation(isolatedMessages, input.canonPool?.text ? { canonPoolText: input.canonPool.text } : undefined)
  return isolatedMessages
}

function extractJsonObjectCandidate(rawText: string): string {
  const stripped = rawText
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim()
  const firstBrace = stripped.indexOf("{")
  const lastBrace = stripped.lastIndexOf("}")
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return stripped.slice(firstBrace, lastBrace + 1)
  }
  return stripped
}

export function parseIsolatedReviewLlmResponse(rawText: string): IsolatedDraftReviewVerdict {
  if (typeof rawText !== "string" || !rawText.trim()) {
    throw new Error("独立评审模型返回空响应")
  }
  let parsed: unknown
  const candidate = extractJsonObjectCandidate(rawText)
  try {
    parsed = JSON.parse(candidate)
  } catch (err) {
    logger.warn("main-control-closure-tools", "strict JSON.parse failed for review verdict, retrying with jsonrepair", { error: toErrorMessage(err) })
    parsed = JSON.parse(jsonrepair(candidate))
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("独立评审结果必须是 JSON 对象")
  }
  const obj = parsed as Record<string, unknown>
  const gatesRaw = obj.gates
  if (!gatesRaw || typeof gatesRaw !== "object" || Array.isArray(gatesRaw)) {
    throw new Error("独立评审结果缺少 gates 对象")
  }
  const gatesObj = gatesRaw as Record<string, unknown>
  if (
    typeof gatesObj.consistency !== "string" ||
    !BINARY_GATE_VALUES.has(gatesObj.consistency as BinaryReviewGateInput)
  ) {
    throw new Error("独立评审 gates.consistency 非法")
  }
  if (
    typeof gatesObj.anti_ai !== "string" ||
    !BINARY_GATE_VALUES.has(gatesObj.anti_ai as BinaryReviewGateInput)
  ) {
    throw new Error("独立评审 gates.anti_ai 非法")
  }

  let qualityGate: QualityReviewGateInput | undefined
  if (gatesObj.quality !== undefined) {
    if (
      typeof gatesObj.quality !== "string" ||
      !QUALITY_GATE_VALUES.has(gatesObj.quality as QualityReviewGateInput)
    ) {
      throw new Error("独立评审 gates.quality 非法")
    }
    qualityGate = gatesObj.quality as QualityReviewGateInput
  }

  let overallScore: number | undefined
  if (obj.overallScore !== undefined) {
    if (
      typeof obj.overallScore !== "number" ||
      !Number.isFinite(obj.overallScore) ||
      obj.overallScore < 0 ||
      obj.overallScore > 10
    ) {
      throw new Error("独立评审 overallScore 必须是 0..10 的数字")
    }
    overallScore = obj.overallScore
  }

  let dimensionScores: Partial<Record<SixReviewDimensionKey, number>> | undefined
  if (obj.dimensionScores !== undefined) {
    if (!obj.dimensionScores || typeof obj.dimensionScores !== "object" || Array.isArray(obj.dimensionScores)) {
      throw new Error("独立评审 dimensionScores 必须是对象")
    }
    const collected: Partial<Record<SixReviewDimensionKey, number>> = {}
    for (const [k, v] of Object.entries(obj.dimensionScores as Record<string, unknown>)) {
      if (!SIX_DIM_KEYS.has(k as SixReviewDimensionKey)) {
        throw new Error(`独立评审包含非法维度键：${k}`)
      }
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 10) {
        throw new Error(`独立评审维度分数非法：${k}`)
      }
      collected[k as SixReviewDimensionKey] = v
    }
    if (Object.keys(collected).length > 0) {
      dimensionScores = collected
    }
  }

  let summary: string | undefined
  if (obj.summary !== undefined) {
    if (typeof obj.summary !== "string") {
      throw new Error("独立评审 summary 必须是字符串")
    }
    const trimmed = obj.summary.trim().slice(0, 4_000)
    if (trimmed) summary = trimmed
  }

  let blockingIssues: string[] | undefined
  if (obj.blockingIssues !== undefined) {
    if (!Array.isArray(obj.blockingIssues)) {
      throw new Error("独立评审 blockingIssues 必须是数组")
    }
    blockingIssues = obj.blockingIssues
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(0, 50)
      .map((item) => item.trim().slice(0, 1_000))
  }

  return {
    gates: {
      consistency: gatesObj.consistency as BinaryReviewGateInput,
      anti_ai: gatesObj.anti_ai as BinaryReviewGateInput,
      ...(qualityGate !== undefined ? { quality: qualityGate } : {}),
    },
    ...(overallScore !== undefined ? { overallScore } : {}),
    ...(dimensionScores !== undefined ? { dimensionScores } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(blockingIssues !== undefined ? { blockingIssues } : {}),
    isolatedContext: true,
    writerHistoryIncluded: false,
  }
}

async function runDefaultIsolatedReview(
  input: IsolatedDraftReviewInput,
): Promise<IsolatedDraftReviewVerdict> {
  if (!input.llmConfig || !input.llmConfig.model.trim()) {
    throw new Error(
      "draft_record_review 缺少可用独立评审模型配置（且未注入 runIsolatedReview），拒绝自证通过",
    )
  }
  const { streamChatManaged } = await import("@/lib/llm-stream")
  // 硬约束：构造全新的 2 条消息数组，绝不传入任何主控写手历史会话；接入热池 B 路由键与可选正典 BP1。
  const isolatedMessages = buildIsolatedReviewMessages(input)
  let responseText = ""
  let streamError: Error | undefined
  await streamChatManaged(
    input.llmConfig,
    isolatedMessages,
    {
      onToken: (token) => {
        responseText += token
      },
      onDone: () => {},
      onError: (err) => {
        streamError = err
      },
    },
    input.signal,
    {
      promptCacheKey: buildPoolBCacheKey(input.projectPath),
      workspaceRole: "review",
    },
    { source: "MainControlIsolatedReview" },
  )
  if (streamError) {
    throw streamError
  }
  return parseIsolatedReviewLlmResponse(responseText)
}

function defaultExportTargetForFormat(root: string, format: ExportBookFormat): string {
  switch (format) {
    case "txt":
      return `${root}/exports/manuscript.txt`
    case "markdown":
      return `${root}/exports/manuscript-md`
    case "pdf":
      return `${root}/exports/manuscript.pdf`
    case "docx":
      return `${root}/exports/manuscript.docx`
    case "epub":
      return `${root}/exports/manuscript.epub`
    case "finalize":
      return `${root}/exports/finalize-bundle`
  }
}

export function resolveSafeExportTarget(
  projectPath: string,
  rawExportPath: unknown,
  format: ExportBookFormat,
  expectedProjectPath?: string,
): string {
  const toolName = "export_book"
  const root = assertStage2ProjectPath(projectPath, toolName, expectedProjectPath)

  if (rawExportPath === undefined || rawExportPath === null) {
    return defaultExportTargetForFormat(root, format)
  }
  if (typeof rawExportPath !== "string") {
    throw new Error(`${toolName}: exportPath 必须是字符串`)
  }
  if (CONTROL_CHAR_RE.test(rawExportPath)) {
    throw new Error(`${toolName}: exportPath 包含非法控制字符`)
  }
  const trimmed = rawExportPath.trim()
  if (!trimmed) {
    throw new Error(`${toolName}: exportPath 不能为空白字符串`)
  }
  if (hasUnsafeEncodedPathTokens(trimmed)) {
    throw new Error(`${toolName}: exportPath 包含非法编码路径字符`)
  }
  if (trimmed.split(/[\\/]+/).some((seg) => seg === "." || seg === "..")) {
    throw new Error(`${toolName}: exportPath 不允许包含 '.' 或 '..' 相对跃迁`)
  }

  const candidateRaw = isAbsolutePath(trimmed) ? trimmed : `${root}/${trimmed}`
  const resolved = normalizeLexicalPath(candidateRaw)
  if (!resolved) {
    throw new Error(`${toolName}: exportPath 路径格式非法`)
  }
  const canonicalRoot = (normalizeLexicalPath(root) ?? root).replace(/\/+$/, "")
  const cleanResolved = resolved.replace(/\/+$/, "")
  if (arePathsEqual(cleanResolved, canonicalRoot)) {
    throw new Error(`${toolName}: exportPath 不能直接指向项目根目录本身`)
  }
  if (!isPathInside(cleanResolved, canonicalRoot)) {
    throw new Error(`${toolName}: exportPath 必须位于受信任项目根目录内`)
  }
  const rootSegCount = canonicalRoot.split("/").filter(Boolean).length
  const relSegments = cleanResolved.split("/").filter(Boolean).slice(rootSegCount)
  if (relSegments.length === 0) {
    throw new Error(`${toolName}: exportPath 不能直接指向项目根目录本身`)
  }
  for (const seg of relSegments) {
    // 剥离 Windows/NTFS 路径段尾随的点与空格后再校验受保护目录（大小写无关覆盖 APFS/Win32）。
    const stripped = seg.replace(/[. ]+$/g, "")
    if (!stripped || stripped === "." || stripped === "..") {
      throw new Error(`${toolName}: exportPath 包含非法路径分段（${seg}）`)
    }
    if (FORBIDDEN_EXPORT_SEGMENT_SET.has(stripped.toLowerCase())) {
      throw new Error(`${toolName}: 禁止向受保护目录写入导出文件（${seg}/）`)
    }
  }
  return cleanResolved
}

interface ParsedExportBookRequest {
  root: string
  format: ExportBookFormat
  exportPath: string
  scope: ManuscriptExportScope
  title?: string
  author?: string
}

function parseExportBookRequest(
  projectPath: string,
  params: Record<string, unknown>,
  expectedProjectPath?: string,
): ParsedExportBookRequest {
  const toolName = "export_book"
  assertAllowedObjectParams(params, EXPORT_BOOK_ALLOWED_KEYS, toolName)

  const rawFormat = params.format ?? "txt"
  if (typeof rawFormat !== "string" || !EXPORT_BOOK_FORMATS.has(rawFormat as ExportBookFormat)) {
    throw new Error(
      `${toolName}: format 必须是 txt | markdown | pdf | docx | epub | finalize`,
    )
  }
  const format = rawFormat as ExportBookFormat

  let mode: "all" | "range" = "all"
  if (params.mode !== undefined && params.mode !== null) {
    if (params.mode !== "all" && params.mode !== "range") {
      throw new Error(`${toolName}: mode 必须是 all 或 range`)
    }
    mode = params.mode
  }
  const startChapter = readOptionalInt(params, "startChapter", 1, 100_000, toolName)
  const endChapter = readOptionalInt(params, "endChapter", 1, 100_000, toolName)
  if (
    startChapter !== undefined &&
    endChapter !== undefined &&
    startChapter > endChapter
  ) {
    throw new Error(`${toolName}: startChapter (${startChapter}) 不能大于 endChapter (${endChapter})`)
  }
  const includeDrafts = readOptionalBoolean(params, "includeDrafts", toolName) ?? false
  const title = readOptionalText(params, "title", 200, true, toolName)
  const author = readOptionalText(params, "author", 200, true, toolName)
  const exportPath = resolveSafeExportTarget(
    projectPath,
    params.exportPath,
    format,
    expectedProjectPath,
  )
  const root = assertStage2ProjectPath(projectPath, toolName, expectedProjectPath)

  return {
    root,
    format,
    exportPath,
    scope: {
      mode,
      ...(startChapter !== undefined ? { startChapter } : {}),
      ...(endChapter !== undefined ? { endChapter } : {}),
      includeDrafts,
    },
    ...(title !== undefined ? { title } : {}),
    ...(author !== undefined ? { author } : {}),
  }
}

let closureTelemetryTail: Promise<void> = Promise.resolve()

const enqueueClosureRunEventPersist: typeof appendRunEventsToStore = (
  storeDeps,
  targetProjectPath,
  events,
) => {
  const task = closureTelemetryTail.then(async () => {
    try {
      await appendRunEventsToStore(storeDeps, targetProjectPath, events)
    } catch (err) {
      logger.warn("main-control-closure-tools", "background run-events persist failed (non-fatal)", {
        projectPath: targetProjectPath,
        error: toErrorMessage(err),
      })
    }
  })
  closureTelemetryTail = task
  return Promise.resolve(createRunEventLedger())
}

/** 等待所有后台排队的闭环工具遥测事件落盘（供测试与关停阶段冲刷）。 */
export function flushClosureTelemetry(): Promise<void> {
  return closureTelemetryTail
}

registerLifecycleFlush("novel:closure-telemetry", () => flushClosureTelemetry())

async function emitClosureTelemetry(
  projectPath: string,
  modulePath: string,
  startedAtMs: number,
  ok: boolean,
  detail: string,
  kind: "stage" | "gate-run",
  actor: "system" | "critic" | "judge",
  extra?: { chapterId?: string | number; evidenceRefs?: readonly string[]; payload?: Record<string, unknown> },
): Promise<void> {
  try {
    // 内存热度同步写入，.novel/run-events.jsonl 落盘走后台串行队列，不阻塞闭环工具返回。
    await emitClosureToolTelemetry(
      { projectPath, modulePath, startedAtMs, ok, detail, kind, actor, ...extra },
      { appendEvents: enqueueClosureRunEventPersist },
    )
  } catch (err) {
    // 闭环遥测非致命
    logger.warn("main-control-closure-tools", "emitClosureToolTelemetry failed (non-fatal)", { modulePath, error: toErrorMessage(err) })
  }
}

async function emitDraftReviewTelemetry(
  projectPath: string,
  startedAtMs: number,
  draftChapterName: string,
  reviewResult: DraftRecordReviewResult,
  fallbackGates: { consistency: BinaryReviewGateInput; anti_ai: BinaryReviewGateInput; quality?: QualityReviewGateInput },
): Promise<void> {
  const verdict =
    reviewResult?.overallVerdict ??
    (() => {
      const gates = reviewResult?.gates ?? fallbackGates
      const quality = gates.quality ?? "not_evaluated"
      if (gates.consistency === "fail" || gates.anti_ai === "fail" || quality === "fail") {
        return "fail" as const
      }
      if (gates.consistency === "not_evaluated" || gates.anti_ai === "not_evaluated") {
        return "pending" as const
      }
      if (quality === "warning") return "warning" as const
      if (quality === "not_evaluated") return "pending" as const
      return "pass" as const
    })()
  const isBlocked = verdict === "fail" || verdict === "manual_review"
  const gateStatus = verdict === "pass" ? "pass" : isBlocked ? "fail" : "skipped"
  const { DRAFT_RECORD_REVIEW_INTENT, GATE_RUN_INTENT_REF_PREFIX } = await import("../governance/gate-run-authority")
  await emitClosureTelemetry(
    projectPath,
    "src/lib/novel/control-plane/main-control-closure-tools.ts",
    startedAtMs,
    !isBlocked,
    `draft_record_review:${verdict}`,
    "gate-run",
    "judge",
    {
      chapterId: reviewResult?.chapterNumber ?? draftChapterName,
      evidenceRefs: [`${GATE_RUN_INTENT_REF_PREFIX}${DRAFT_RECORD_REVIEW_INTENT}`],
      payload: {
        gate: "draft-record-review",
        status: gateStatus,
        overallVerdict: verdict,
        ...(verdict === "pass" || isBlocked ? { pass: verdict === "pass" } : {}),
        ...(reviewResult?.blockingGate ? { blockingGate: reviewResult.blockingGate } : {}),
      },
    },
  )
}

function buildWorkflowSettleArcTool(
  projectPath: string,
  deps?: Partial<MainControlClosureToolDeps>,
): Tool {
  const expectedProjectPath = deps?.expectedProjectPath
  const maxOutputChars = deps?.maxOutputChars
  return {
    name: "workflow_settle_arc",
    description:
      "需确认弧/卷末结算写入（对应 MCP workflow.settle_arc）：将弧审阅/弧摘要/卷摘要/完本标记原子写入 .novel/status.json 与 .novel/segment-summaries.json，绝不修改正式章节。",
    category: "write",
    permission: "confirm",
    deferLoading: true, searchHints: ["弧结算", "卷摘要", "完本", "settle", "arc", "volume", "closure"],
    parameters: {
      chapterNumber: { type: "integer", description: "结算归属章号（>=1）" },
      volumeNumber: { type: "integer", description: "卷号（>=1）" },
      arcLabel: { type: "string", description: "弧名称标签" },
      arcReview: { type: "boolean", description: "标记已完成弧审阅" },
      arcReviewNotes: { type: "string", description: "弧审阅备注（会写入 segment-summaries）" },
      arcSummary: { type: "string", description: "本弧滚动摘要正文" },
      arcSummaryCompleted: { type: "boolean", description: "标记已完成弧摘要" },
      volumeSummary: { type: "string", description: "本卷摘要正文" },
      volumeSummaryCompleted: { type: "boolean", description: "标记已完成卷摘要" },
      bookCompleted: { type: "boolean", description: "是否标记全书完本结算" },
      endingAnswered: { type: "boolean", description: "完结门控：终局命题是否已正面回答" },
      characterFatesClear: { type: "boolean", description: "完结门控：主角与重要配角命运是否已明确" },
      userExpectationMet: { type: "boolean", description: "完结门控（可选证据项）：用户启动预期是否相符" },
    },
    generatePreview: async (params) => {
      const root = assertStage2ProjectPath(projectPath, "workflow_settle_arc", expectedProjectPath)
      const parsed = parseSettleArcParams(params)
      const hasSegmentWrite =
        parsed.arcSummary !== undefined ||
        parsed.volumeSummary !== undefined ||
        parsed.arcReviewNotes !== undefined
      const lines = [
        "即将执行弧/卷末结算（尚未写入磁盘）：",
        `- 目标项目：${root}`,
        `- 落盘文件：${root}/.novel/status.json${hasSegmentWrite ? ` + ${root}/.novel/segment-summaries.json` : ""}`,
      ]
      if (parsed.chapterNumber !== undefined) lines.push(`- 章节号：第 ${parsed.chapterNumber} 章`)
      if (parsed.volumeNumber !== undefined) lines.push(`- 卷号：第 ${parsed.volumeNumber} 卷`)
      if (parsed.arcLabel !== undefined) lines.push(`- 弧标签：${String(parsed.arcLabel)}`)
      if (parsed.bookCompleted === true) lines.push("- 完本标记：bookCompleted=true")
      lines.push("", "确认后执行，绝不修改正式章节正文。")
      return lines.join("\n")
    },
    execute: async (params) => {
      const t0 = Date.now()
      try {
        const root = assertStage2ProjectPath(projectPath, "workflow_settle_arc", expectedProjectPath)
        const parsed = parseSettleArcParams(params)
        const settleRunner =
          deps?.runWorkflowSettleArc ??
          (await import("@/lib/mcp/workflow-settle-arc-tool")).runWorkflowSettleArc
        const result = await settleRunner(root, parsed)
        await emitClosureTelemetry(root, "src/lib/novel/control-plane/main-control-closure-tools.ts", t0, true, "workflow_settle_arc", "stage", "system", { chapterId: result.chapterNumber ?? undefined, payload: { stage: result.bookCompletedState ? "deliver" : "retrospective" } })
        return formatMainControlMcpOutput(result, maxOutputChars)
      } catch (err) {
        return `错误：workflow_settle_arc 执行失败 - ${toErrorMessage(err)}`
      }
    },
  }
}

async function findDraftForReview(root: string, draftId: string, draftManager: typeof import("../chapter/draft-manager"), deps?: Partial<MainControlClosureToolDeps>): Promise<ChapterDraft | null> {
  if (deps?.readDraft) return deps.readDraft(root, draftId)
  if (deps?.listDrafts) return (await deps.listDrafts(root)).find((d) => d.id === draftId) ?? null
  const readById = (draftManager as { readChapterDraftById?: (pp: string, id: string) => Promise<ChapterDraft | null> }).readChapterDraftById
  return typeof readById === "function" ? readById(root, draftId) : (await draftManager.listChapterDrafts(root)).find((d) => d.id === draftId) ?? null
}
async function resolveCanonPoolForReview(root: string, draftId: string, chapterNumber: number | undefined, deps?: Partial<MainControlClosureToolDeps>): Promise<ProjectCanonPool | undefined> {
  if (deps?.canonPool) return deps.canonPool
  if (!deps?.resolveCanonPool) return undefined
  try { return await deps.resolveCanonPool(root, chapterNumber) } catch (err) {
    logger.warn("main-control-closure-tools", "resolveCanonPool failed, continuing without BP1 prefix", { projectPath: root, draftId, error: toErrorMessage(err) })
    return undefined
  }
}
async function executeDraftRecordReview(
  projectPath: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  deps?: Partial<MainControlClosureToolDeps>,
): Promise<string> {
  const root = assertStage2ProjectPath(projectPath, "draft_record_review", deps?.expectedProjectPath)
  const parsed = parseDraftRecordReviewRequest(params)
  const draftManager = await import("../chapter/draft-manager")
  const draft = await findDraftForReview(root, parsed.draftId, draftManager, deps)

  if (!draft) {
    throw new Error(`找不到草稿：${parsed.draftId}`)
  }
  if (draft.status !== "draft") {
    throw new Error(
      `DRAFT_NOT_REVIEWABLE: 草稿 ${parsed.draftId} 当前状态为 ${draft.status}，仅允许审阅 status="draft" 的草稿`,
    )
  }

  const { computeCheckpointDigest } = await import("../pipeline/checkpoint-digest")
  const actualSha256 = (await computeCheckpointDigest(draft.content)).toLowerCase()
  if (parsed.expectedSha256 && actualSha256 !== parsed.expectedSha256) {
    throw new Error(
      `DRAFT_SHA256_MISMATCH: 草稿 ${parsed.draftId} 正文校验和不匹配（期望 ${parsed.expectedSha256}，实际 ${actualSha256}）`,
    )
  }

  const chapterNumber = draftManager.readDraftChapterNumber(draft.chapterName)
  const canonPool = await resolveCanonPoolForReview(root, draft.id, chapterNumber, deps)
  const isolatedInput: IsolatedDraftReviewInput = {
    projectPath: root,
    draftId: draft.id,
    chapterName: draft.chapterName,
    ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    content: draft.content,
    bodySha256: actualSha256,
    ...(parsed.focusNotes !== undefined ? { focusNotes: parsed.focusNotes } : {}),
    ...(canonPool ? { canonPool } : {}),
    ...(deps?.llmConfig ? { llmConfig: deps.llmConfig } : {}),
    ...(signal ? { signal } : {}),
  }

  const reviewPromise = deps?.runIsolatedReview
    ? deps.runIsolatedReview(isolatedInput)
    : runDefaultIsolatedReview(isolatedInput)
  const recordRunnerPromise = deps?.runDraftRecordReview
    ? Promise.resolve(deps.runDraftRecordReview)
    : import("@/lib/mcp/draft-record-review-tool").then((m) => m.runDraftRecordReview)
  const [verdict, recordRunner] = await Promise.all([reviewPromise, recordRunnerPromise])

  if (!verdict || verdict.isolatedContext !== true || verdict.writerHistoryIncluded !== false) {
    throw new Error("draft_record_review: 独立评审未返回有效上下文隔离声明")
  }
  const validatedVerdict = parseIsolatedReviewLlmResponse(JSON.stringify(verdict))
  const t0 = Date.now()
  const reviewResult = await recordRunner(
    root,
    {
      draftId: draft.id,
      expectedSha256: actualSha256,
      gates: validatedVerdict.gates,
      ...(validatedVerdict.overallScore !== undefined ? { overallScore: validatedVerdict.overallScore } : {}),
      ...(validatedVerdict.dimensionScores !== undefined ? { dimensionScores: validatedVerdict.dimensionScores } : {}),
      ...(validatedVerdict.summary !== undefined ? { summary: validatedVerdict.summary } : {}),
      ...(validatedVerdict.blockingIssues !== undefined ? { blockingIssues: validatedVerdict.blockingIssues } : {}),
      reviewerRole: "isolated_reviewer",
      autoArmEnabled: parsed.autoArmEnabled,
    },
    {
      callerProfile: "reviewer",
      ...(deps?.listDrafts ? { listDrafts: deps.listDrafts } : {}),
      ...(deps?.readDraft ? { readDraft: deps.readDraft } : {}),
    },
  )
  await emitDraftReviewTelemetry(root, t0, draft.chapterName, reviewResult, validatedVerdict.gates)
  return formatMainControlMcpOutput(
    { isolatedContext: true, writerHistoryIncluded: false, review: reviewResult },
    deps?.maxOutputChars,
  )
}

function buildDraftRecordReviewTool(
  projectPath: string,
  deps?: Partial<MainControlClosureToolDeps>,
): Tool {
  return {
    name: "draft_record_review",
    description:
      "需确认草稿独立审阅与门控写回（对应 MCP draft.record_review）：在零写手历史消息的独立评审上下文复核指定草稿并跑机械门控兜底，更新草稿评审门控，绝不自动采纳正文。",
    category: "write",
    permission: "confirm",
    deferLoading: true, searchHints: ["草稿评审", "独立审阅", "门控写回", "draft", "review", "record"],
    parameters: {
      draftId: { type: "string", description: "待审草稿 ID", required: true },
      expectedSha256: {
        type: "string",
        description: "可选草稿正文 SHA-256 校验和，用于防 TOCTOU 篡改",
      },
      focusNotes: {
        type: "string",
        description: "可选审阅关注要点（传递给独立评审上下文）",
      },
      autoArmEnabled: {
        type: "boolean",
        description: "门控全绿时是否武装 ready（绝不自动 accepted），默认 true",
      },
    },
    generatePreview: async (params) => {
      const root = assertStage2ProjectPath(projectPath, "draft_record_review", deps?.expectedProjectPath)
      const parsed = parseDraftRecordReviewRequest(params)
      const lines = [
        `即将启动独立上下文审阅草稿「${parsed.draftId}」（尚未写入磁盘）：`,
        `- 目标项目：${root}`,
        "- 评审隔离：独立双消息评审上下文（零写手对话历史）+ 确定性机械门控兜底",
        `- 写回范围：更新 ${root}/.novel/status.json 与草稿 frontmatter（绝不自动采纳）`,
      ]
      if (parsed.expectedSha256) lines.push(`- 期望 SHA-256：${parsed.expectedSha256}`)
      if (parsed.focusNotes) lines.push(`- 重点核查：${parsed.focusNotes}`)
      return lines.join("\n")
    },
    execute: async (params, signal) => {
      try {
        return await executeDraftRecordReview(projectPath, params, signal, deps)
      } catch (err) {
        return `错误：draft_record_review 执行失败 - ${toErrorMessage(err)}`
      }
    },
  }
}

interface ExportBookOutcome {
  format: ExportBookFormat
  success?: boolean
  message?: string
  [key: string]: unknown
}

async function runExportBookFormat(
  parsed: ParsedExportBookRequest,
  deps?: Partial<MainControlClosureToolDeps>,
): Promise<ExportBookOutcome> {
  const exportMod = await import("../export-kit/export")
  const meta = parsed.title || parsed.author
    ? {
        ...(parsed.title ? { title: parsed.title } : {}),
        ...(parsed.author ? { author: parsed.author } : {}),
      }
    : undefined

  switch (parsed.format) {
    case "txt": {
      const runner = deps?.exportNovelTxt ?? exportMod.exportNovelTxt
      const res = await runner({ projectPath: parsed.root, exportPath: parsed.exportPath, scope: parsed.scope })
      return { format: "txt", ...res }
    }
    case "markdown": {
      const runner = deps?.exportProject ?? exportMod.exportProject
      const res = await runner({ projectPath: parsed.root, exportPath: parsed.exportPath, scope: parsed.scope })
      return { format: "markdown", ...res }
    }
    case "pdf": {
      const runner = deps?.exportNovelPdf ?? exportMod.exportNovelPdf
      const res = await runner({
        projectPath: parsed.root,
        exportPath: parsed.exportPath,
        scope: parsed.scope,
        ...(parsed.title ? { title: parsed.title } : {}),
        ...(parsed.author ? { author: parsed.author } : {}),
      })
      return { format: "pdf", ...res }
    }
    case "docx": {
      const runner = deps?.exportNovelDocx ?? exportMod.exportNovelDocx
      const res = await runner({ projectPath: parsed.root, exportPath: parsed.exportPath, scope: parsed.scope })
      return { format: "docx", ...res }
    }
    case "epub": {
      const runner = deps?.exportNovelEpub ?? exportMod.exportNovelEpub
      const res = await runner({
        projectPath: parsed.root,
        exportPath: parsed.exportPath,
        scope: parsed.scope,
        ...(meta ? { meta } : {}),
      })
      return { format: "epub", ...res }
    }
    case "finalize": {
      const runner = deps?.finalizeManuscript ?? exportMod.finalizeManuscript
      const res = await runner({
        projectPath: parsed.root,
        exportDir: parsed.exportPath,
        scope: parsed.scope,
        ...(meta ? { meta } : {}),
      })
      return { format: "finalize", exportedPath: res.exportedDir, ...res }
    }
  }
}

function buildExportBookTool(
  projectPath: string,
  deps?: Partial<MainControlClosureToolDeps>,
): Tool {
  const expectedProjectPath = deps?.expectedProjectPath
  const maxOutputChars = deps?.maxOutputChars
  return {
    name: "export_book",
    description:
      "需确认书稿导出（沙箱受限）：在项目安全导出目录导出 TXT / Markdown / PDF / DOCX / EPUB 或定稿包，只读正式/作用域章节，绝不写入 .novel/QM/wiki/drafts。",
    category: "write",
    permission: "confirm",
    deferLoading: true, searchHints: ["导出书稿", "定稿包", "TXT", "EPUB", "DOCX", "PDF", "export", "book"],
    parameters: {
      format: {
        type: "string",
        description: "导出格式（txt | markdown | pdf | docx | epub | finalize，默认 txt）",
        enum: ["txt", "markdown", "pdf", "docx", "epub", "finalize"],
      },
      exportPath: {
        type: "string",
        description: "项目内导出路径（可选，默认写至 exports/ 下且严禁写入受保护目录）",
      },
      mode: {
        type: "string",
        description: "导出章节范围（all 全本，默认；range 指定章区间）",
        enum: ["all", "range"],
      },
      startChapter: { type: "integer", description: "起始章号（range 模式）" },
      endChapter: { type: "integer", description: "结束章号（range 模式）" },
      includeDrafts: {
        type: "boolean",
        description: "是否包含非终稿（仅 txt/markdown/pdf 支持；默认 false）",
      },
      title: { type: "string", description: "书稿标题元数据（可选）" },
      author: { type: "string", description: "作者署名元数据（可选）" },
    },
    generatePreview: async (params) => {
      const parsed = parseExportBookRequest(projectPath, params, expectedProjectPath)
      const rangeText =
        parsed.scope.mode === "range"
          ? `第 ${parsed.scope.startChapter ?? 1} 至 ${parsed.scope.endChapter ?? "末"} 章`
          : "全部可导出章节"
      return [
        "即将导出书稿（尚未写入磁盘）：",
        `- 导出格式：${parsed.format}`,
        `- 目标路径：${normalizePath(parsed.exportPath)}`,
        `- 章节范围：${rangeText}${parsed.scope.includeDrafts ? "（含未终稿标注）" : "（仅终稿）"}`,
        "",
        "确认后执行，仅读取章节导出文件，不修改正式正文或正式记忆。",
      ].join("\n")
    },
    execute: async (params) => {
      const t0 = Date.now()
      try {
        const parsed = parseExportBookRequest(projectPath, params, expectedProjectPath)
        const outcome = await runExportBookFormat(parsed, deps)
        if (outcome.success === false) {
          const detail = typeof outcome.message === "string" && outcome.message.trim() ? outcome.message.trim() : "导出器返回失败"
          await emitClosureTelemetry(parsed.root, "src/lib/novel/export-kit/export.ts", t0, false, `export_book:${parsed.format}`, "stage", "system", { payload: { stage: "deliver", format: parsed.format } })
          return `错误：export_book 执行失败 - ${detail}`
        }
        await emitClosureTelemetry(parsed.root, "src/lib/novel/export-kit/export.ts", t0, true, `export_book:${parsed.format}`, "stage", "system", { payload: { stage: "deliver", format: parsed.format } })
        return formatMainControlMcpOutput({ ...outcome, meta: { formalChaptersMutated: false } }, maxOutputChars)
      } catch (err) {
        return `错误：export_book 执行失败 - ${toErrorMessage(err)}`
      }
    },
  }
}

/**
 * 构建主控 Agent 闭环 3 项确认式写工具：`workflow_settle_arc`、`draft_record_review`、`export_book`。
 */
export function createMainControlClosureTools(
  projectPath: string,
  deps?: Partial<MainControlClosureToolDeps>,
): Tool[] {
  return [
    buildWorkflowSettleArcTool(projectPath, deps),
    buildDraftRecordReviewTool(projectPath, deps),
    buildExportBookTool(projectPath, deps),
  ]
}
