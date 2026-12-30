/**
 * deep-chapter-stage6-polish.ts — Stage 6 原位 Span 润色与零 LLM P0 阻断回滚门
 *
 * 职责：
 *  1. 收集已知专名（contextPack.activeEntities + character-states.json，失败降级 []）；
 *  2. 无模板覆写时以 lockProtectedSpans 加锁并在 extraInstructions 注入保真与 JSON span 编辑计划指令
 *     （保持 buildStableContextPrefix 与 [FINAL_POLISH_STAGE_MARKER] 前置不变）；有覆写时传未加锁正文；
 *  3. 不因 slopPenalty=0 短路 LLM，始终执行 collectModelText；
 *  4. 双轨解析（轨道 A span_edits 原子写回防半应用 / 轨道 B plain_text_compat 向后兼容）+ 零 LLM P0 硬阻断门。
 */
import { stripEmbeddedStateDeltaFence } from "../review/state-delta-light-check"
import { buildPoolBCacheKey } from "@/lib/prompt-cache-key"
import type { UserMemoryStore } from "@/lib/user-memory/types"
import { bytesToHex, logger, toErrorMessage } from "@/lib/utils"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { createManagedStreamChat } from "@/lib/llm-stream"
import { formatStageThinking } from "./chapter-utils"
import { writeDraft } from "./draft-manager"
import { loadCharacterStates } from "../character/character-state"
import { isDefaultMissingFileError } from "../projection-store"
import type { ContextPack } from "../context/context-engine"
import { applyDeAiSpanEdits, parseDeAiEditPlanChecked, type DeAiSpanEdit } from "../de-ai/de-ai-adapter"
import {
  buildPreserveDirective,
  lockProtectedSpans,
  partitionProperNounCharacters,
  type PreserveLock,
} from "../de-ai/de-ai-preserve-lock"
import {
  checkSemanticPreservation,
  type SemanticPreservationResult,
} from "../de-ai/de-ai-semantic-preservation"
import {
  compareOvercorrectionDelta,
  type OvercorrectionDeltaReport,
} from "../de-ai/anti-overcorrection-detector"
import type {
  DeepChapterGenerationCallbacks,
  DeepChapterGenerationDeps,
  DeepChapterGenerationInput,
} from "./deep-chapter-generation"
import { buildDeepChapterFinalPolishPrompt, resolveChapterLengthSpec, type ChapterLengthSpec } from "./deep-chapter-prompts"
import { collectModelText, USER_ABORT_MESSAGE } from "./deep-chapter-runtime-support"
import { assertNotAborted } from "./deep-chapter-utils"
import { reviewChapter } from "../review/review-adapter"
import {
  detectGarbledTextFault,
  detectStage6MetaCommentaryLeak,
  runDocumentQualityGate,
  type DocumentQualityGateResult,
  type Stage6MetaLeakResult,
} from "../review/document-quality-gate"
import { resolveDeAiGenre } from "../planning/genre-codes"
import {
  hasSevereProperNounViolation,
  verifyProperNounInvariance,
  type ProperNounInvarianceResult,
} from "../de-ai/mechanical-slop-core"
import { getNovelRoleTemperature, resolveOptionalRoleModel } from "../tools/model-resolver"
import { loadPromptOverridesStore } from "../skills/prompt-overrides-store"
import { resolveTaskExtraPrompt } from "../pipeline/task-customization"
import type { WatchdogState } from "../kernel/watchdog"
import type { BookStructureProfile } from "../book-analysis/types"

export type { Stage6MetaLeakResult } from "../review/document-quality-gate"
export { detectStage6MetaCommentaryLeak } from "../review/document-quality-gate"

export type Stage6PolishMode =
  | "span_edits"
  | "plain_text_compat"
  | "rolled_back_p0"
  | "unchanged"

export interface Stage6EditReceiptEntry {
  readonly id: string
  readonly before: string
  readonly after: string
  readonly rule: string
  readonly status: "applied" | "retained" | "rejected"
  readonly reason?: string
}

export interface Stage6EditReceipt {
  readonly contentSha256: string
  readonly edits: readonly Stage6EditReceiptEntry[]
}

export interface Stage6PolishResult {
  readonly content: string
  readonly mode: Stage6PolishMode
  readonly rolledBack: boolean
  readonly rolledBackReason?: string
  readonly appliedEditsCount: number
  readonly properNounCheck: ProperNounInvarianceResult
  readonly metaLeakResult: Stage6MetaLeakResult
  readonly qualityGateReport: DocumentQualityGateResult
  readonly semanticPreservation?: SemanticPreservationResult
  /** Wave 6 additive: 润色前后反矫枉过正增量诊断（严守 Anti-AI P1 不退化） */
  readonly overcorrectionDelta?: OvercorrectionDeltaReport
  /** W1-4 additive: 逐条润色回执（挂草稿元数据，严守 Draft-first 与 .novel/status.json 单真源） */
  readonly editReceipt?: Stage6EditReceipt
}

export interface ExecuteStage6SpanPolishParams {
  readonly writingConfig: LlmConfig
  readonly outlinePrompt: string
  readonly contextPrompt: string
  readonly taskBrief: string
  readonly currentContent: string
  readonly input: DeepChapterGenerationInput
  readonly contextPack: ContextPack
  readonly callbacks: DeepChapterGenerationCallbacks
  readonly deps: DeepChapterGenerationDeps
  readonly signal?: AbortSignal
  readonly knownProperNouns?: readonly string[]
  readonly customDeAiSkill?: string
  readonly userMemoryStore?: UserMemoryStore
  readonly lengthSpec: ChapterLengthSpec
  readonly cachePrefix?: string
  readonly canonPoolText?: string
  readonly writingStyleContext?: string
  readonly structureProfile?: BookStructureProfile | string
  readonly onPartial?: (reason: string) => void
  readonly watchdog?: WatchdogState
}

interface Stage6P0GateEvaluation {
  readonly blocked: boolean
  readonly reason?: string
  readonly properNounCheck: ProperNounInvarianceResult
  readonly metaLeakResult: Stage6MetaLeakResult
  readonly qualityGateReport: DocumentQualityGateResult
  readonly semanticPreservation: SemanticPreservationResult
}

const STAGE6_STAGE_TITLE = "阶段6：简单审查与去AI味"

const STAGE6_SPAN_EDIT_DIRECTIVE = [
  "## 原位 JSON 片段润色输出格式（优先）",
  "请仅针对需要去除 AI 味、机械套话或复读的局部片段输出原位编辑计划，未涉及修改的段落与句子必须保持一字不动。",
  "请直接返回严格 JSON 数组（不要输出 Markdown 代码块标记或解释说明）：",
  '[{"original_text":"待润色文本中严格唯一存在的原片段（原样保留 ⟦LOCKn⟧ 占位符）","replacement_text":"润色后的替换片段（原样保留 ⟦LOCKn⟧ 占位符）","note":"简短说明"}]',
  "若正文已足够自然无需修改，请直接返回空数组 []。",
].join("\n")

/**
 * 收集 Stage 6 已知专名：合并显式传入专名、在世 activeEntities 与在世角色状态库（排除已故角色，读盘失败优雅降级 []）。
 */
export async function collectStage6ProperNouns(
  projectPath: string,
  contextPack: ContextPack,
  explicitProperNouns: readonly string[] = [],
  chapterNumber?: number,
): Promise<string[]> {
  let activeCharacterNames: string[] = []
  let deceasedNames: string[] = []
  let characterStatesUnreliable = false
  if (projectPath.trim().length > 0) {
    try {
      const store = await loadCharacterStates(projectPath)
      const partitioned = partitionProperNounCharacters(store?.characters, chapterNumber)
      activeCharacterNames = partitioned.activeNames
      deceasedNames = partitioned.deceasedNames
    } catch (error) {
      if (!isDefaultMissingFileError(error)) {
        // DEF-036: 角色状态库损坏/不可读时无法过滤已故角色，保守不将未核验的 activeEntities 注入专名锁。
        characterStatesUnreliable = true
        logger.error("DeepChapter", "Stage 6 loadCharacterStates failed (non-ENOENT); withholding unverified activeEntities", {
          error: toErrorMessage(error),
        })
      } else {
        logger.warn("DeepChapter", "Stage 6 loadCharacterStates missing (ENOENT)", {
          error: toErrorMessage(error),
        })
      }
      activeCharacterNames = []
      deceasedNames = []
    }
  }
  const deceasedSet = new Set(deceasedNames)
  const entityNames = !characterStatesUnreliable && Array.isArray(contextPack.activeEntities)
    ? contextPack.activeEntities
        .map((entity) => (entity?.name ?? "").trim())
        .filter((name) => name.length > 0 && !deceasedSet.has(name))
    : []
  return [
    ...new Set(
      [...explicitProperNouns, ...entityNames, ...activeCharacterNames]
        .map((noun) => noun.trim())
        .filter((noun) => noun.length > 0),
    ),
  ]
}

function buildStage6StylePreservationBlock(
  writingStyleContext?: string,
  structureProfile?: BookStructureProfile | string,
): string {
  const parts: string[] = []
  const styleText = writingStyleContext?.trim() ?? ""
  if (styleText) {
    parts.push([
      "## 目标文风保护（只读·禁止洗白）",
      "润色去 AI 味时必须保留目标仿写文风的句式节奏、描写密度与声线特征，严禁将作者设定的特色文风洗白成千篇一律的通用网文腔：",
      styleText.slice(0, 1200),
    ].join("\n"))
  }
  if (typeof structureProfile === "string" && structureProfile.trim()) {
    parts.push(`## 结构节奏保护（只读）\n${structureProfile.trim().slice(0, 600)}`)
  } else if (structureProfile && typeof structureProfile === "object") {
    const tpl = structureProfile.desensitizedTemplate
    const summary = [tpl?.volumeArcTemplate, tpl?.hookDistributionGuide].filter(Boolean).join("；").trim()
    if (summary) parts.push(`## 结构节奏保护（只读）\n${summary.slice(0, 600)}`)
  }
  return parts.join("\n\n")
}

function buildStage6ExtraInstructions(
  writingTaskExtra: string,
  lock: PreserveLock | null,
  stylePreservationBlock?: string,
): string | undefined {
  const parts: string[] = []
  if (writingTaskExtra.trim()) parts.push(writingTaskExtra.trim())
  if (stylePreservationBlock?.trim()) parts.push(stylePreservationBlock.trim())
  if (lock) {
    parts.push(buildPreserveDirective(lock.spans))
    parts.push(STAGE6_SPAN_EDIT_DIRECTIVE)
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined
}

/**
 * 零 LLM P0 阻断门（Consistency(P0) > Anti-AI(P1) > Quality(P2)）：
 * 轨道 A 或含 ⟦LOCK 占位符时强制 lock.verify 全项校验；纯文本兼容路径仅核查残余占位符、
 * 专名频次守恒、元评论/重复章头与文档质量门硬故障（不因短文本 ocrRecommended 误杀）。
 */
function evaluateStage6P0Gate(params: {
  readonly currentContent: string
  readonly candidate: string
  readonly knownProperNouns: readonly string[]
  readonly lock: PreserveLock | null
  readonly verifyLock: boolean
}): Stage6P0GateEvaluation {
  const { currentContent, candidate, knownProperNouns, lock, verifyLock } = params
  const residualTokens = candidate.match(/⟦LOCK\d+⟧/g) ?? []
  const hasUnclosedLock = residualTokens.length === 0 && candidate.includes("⟦LOCK")
  const lockCheck = verifyLock && lock ? lock.verify(candidate) : { restored: true, missing: [] }
  const properNounCheck = verifyProperNounInvariance(currentContent, candidate, knownProperNouns)
  const metaLeakResult = detectStage6MetaCommentaryLeak(candidate)
  const qualityGateReport = runDocumentQualityGate(candidate)
  const garbled = detectGarbledTextFault(candidate)
  const semanticPreservation = checkSemanticPreservation(currentContent, candidate, {
    characterNames: knownProperNouns,
  })

  const reasons: string[] = []
  if (residualTokens.length > 0) {
    reasons.push(`residual_lock_tokens:${[...new Set(residualTokens)].join(",")}`)
  } else if (hasUnclosedLock) {
    reasons.push("residual_unclosed_lock_token")
  }
  if (!lockCheck.restored) {
    reasons.push(`lock_verify_failed:${lockCheck.missing.join(",")}`)
  }
  if (hasSevereProperNounViolation(properNounCheck)) {
    reasons.push(`proper_noun_violation:${properNounCheck.summary}`)
  }
  if (semanticPreservation.hasP0Block) {
    const p0Kinds = semanticPreservation.violations
      .filter((v) => v.severity === "p0_block")
      .map((v) => v.kind)
    reasons.push(`semantic_preservation_violation:${[...new Set(p0Kinds)].join(",")}`)
  }
  if (metaLeakResult.leaked) {
    reasons.push(`meta_commentary_leak:${metaLeakResult.matchedPatterns.join(",")}`)
  }
  if (qualityGateReport.cleanedText.trim().length === 0) {
    reasons.push("empty_cleaned_text")
  }
  if (qualityGateReport.watermarkRemovedCount > 0) {
    reasons.push(`watermark_detected:${qualityGateReport.watermarkRemovedCount}`)
  }
  if (qualityGateReport.invisibleCharsStripped > 0) {
    reasons.push(`invisible_bypass_chars:${qualityGateReport.invisibleCharsStripped}`)
  }
  if (garbled) {
    reasons.push("garbled_text_fault")
  }

  return {
    blocked: reasons.length > 0,
    reason: reasons.length > 0 ? reasons.join("; ") : undefined,
    properNounCheck,
    metaLeakResult,
    qualityGateReport,
    semanticPreservation,
  }
}

async function computeContentSha256(content: string): Promise<string> {
  const bytes = new TextEncoder().encode(content)
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes)
  return bytesToHex(new Uint8Array(digest))
}

function buildSpanEditReceiptEntries(
  restoredEdits: readonly DeAiSpanEdit[],
  statusOverride?: { readonly status: "rejected"; readonly reason: string; readonly failedIds?: ReadonlySet<string> },
): Stage6EditReceiptEntry[] {
  return restoredEdits.map((edit) => {
    const id = edit.id
    const rule = edit.note?.trim() || "de_ai_span_edit"
    if (statusOverride) {
      const isSpecificFailure = !statusOverride.failedIds || statusOverride.failedIds.has(id)
      return {
        id,
        before: edit.originalText,
        after: edit.replacementText,
        rule,
        status: "rejected",
        reason: isSpecificFailure ? statusOverride.reason : `atomic_rollback:${statusOverride.reason}`,
      }
    }
    const unchanged = edit.originalText === edit.replacementText
    return {
      id,
      before: edit.originalText,
      after: edit.replacementText,
      rule,
      status: unchanged ? "retained" : "applied",
    }
  })
}

const STAGE6_OVERCORRECTION_PENALTY_ROLLBACK_THRESHOLD = 0.45

function evaluateOvercorrectionRollback(
  currentContent: string,
  delta: OvercorrectionDeltaReport,
): { readonly rollback: boolean; readonly reason?: string } {
  if (!delta.regressed) return { rollback: false }
  if (currentContent.trim().length < 30 || detectStage6MetaCommentaryLeak(currentContent).leaked) {
    return { rollback: false }
  }
  const hasGenuineRegression =
    delta.addedHighHitsCount > 0
    || delta.rawPenaltyDelta >= STAGE6_OVERCORRECTION_PENALTY_ROLLBACK_THRESHOLD
  if (!hasGenuineRegression) {
    return { rollback: false }
  }
  const kinds = [...new Set(delta.after.hits.map((hit) => hit.kind))].join(",")
  const reason =
    `overcorrection_degradation:delta=+${delta.rawPenaltyDelta.toFixed(2)},added=${delta.addedHitsCount},addedHigh=${delta.addedHighHitsCount}`
    + (kinds ? `,kinds=${kinds}` : "")
  return { rollback: true, reason }
}

function buildRolledBackResult(
  currentContent: string,
  knownProperNouns: readonly string[],
  reason: string,
  callbacks: DeepChapterGenerationCallbacks,
  failedGate?: Stage6P0GateEvaluation,
  receiptEntries: readonly Stage6EditReceiptEntry[] = [],
  overcorrectionDelta?: OvercorrectionDeltaReport,
): Stage6PolishResult {
  const isOvercorrection = reason.startsWith("overcorrection_degradation:")
  logger.warn(
    "DeepChapter",
    isOvercorrection
      ? "Stage 6 anti-overcorrection gate rolled back polish output"
      : "Stage 6 P0 gate rolled back polish output",
    { reason },
  )
  callbacks.onThinking?.(
    formatStageThinking(
      STAGE6_STAGE_TITLE,
      isOvercorrection
        ? `反矫枉过正门控触发并自动回滚（保留润色前版本）：${reason}`
        : `P0 门控阻断并自动回滚：${reason}`,
    ),
  )
  return {
    content: currentContent,
    mode: "rolled_back_p0",
    rolledBack: true,
    rolledBackReason: reason,
    appliedEditsCount: 0,
    properNounCheck:
      failedGate?.properNounCheck ??
      verifyProperNounInvariance(currentContent, currentContent, knownProperNouns),
    metaLeakResult: failedGate?.metaLeakResult ?? detectStage6MetaCommentaryLeak(currentContent),
    qualityGateReport: failedGate?.qualityGateReport ?? runDocumentQualityGate(currentContent),
    ...(failedGate?.semanticPreservation ? { semanticPreservation: failedGate.semanticPreservation } : {}),
    ...(overcorrectionDelta ? { overcorrectionDelta } : {}),
    editReceipt: { contentSha256: "", edits: receiptEntries },
  }
}

function applyStage6SpanEditsTrack(params: {
  readonly currentContent: string
  readonly edits: readonly DeAiSpanEdit[]
  readonly knownProperNouns: readonly string[]
  readonly lock: PreserveLock | null
  readonly callbacks: DeepChapterGenerationCallbacks
}): Stage6PolishResult {
  const { currentContent, edits, knownProperNouns, lock, callbacks } = params
  if (edits.length === 0) {
    const baseline = evaluateStage6P0Gate({
      currentContent,
      candidate: currentContent,
      knownProperNouns,
      lock: null,
      verifyLock: false,
    })
    return {
      content: currentContent,
      mode: "unchanged",
      rolledBack: false,
      appliedEditsCount: 0,
      properNounCheck: baseline.properNounCheck,
      metaLeakResult: baseline.metaLeakResult,
      qualityGateReport: baseline.qualityGateReport,
      editReceipt: { contentSha256: "", edits: [] },
    }
  }
  const restoreText = (text: string): string => (lock ? lock.restore(text) : text)
  const restoredEdits = edits.map((edit) => ({
    ...edit,
    originalText: restoreText(edit.originalText),
    replacementText: restoreText(edit.replacementText),
  }))
  const editRes = applyDeAiSpanEdits(currentContent, restoredEdits)
  if (!editRes.ok) {
    const failedIdSet = new Set(editRes.failed.map((item) => item.id))
    const failedIds = [...failedIdSet].join(",")
    const reason = `span_edit_apply_failed:${failedIds}`
    return buildRolledBackResult(
      currentContent,
      knownProperNouns,
      reason,
      callbacks,
      undefined,
      buildSpanEditReceiptEntries(restoredEdits, {
        status: "rejected",
        reason,
        failedIds: failedIdSet,
      }),
    )
  }
  const gateLock = lock ?? lockProtectedSpans(currentContent, { extraProperNouns: knownProperNouns })
  const gate = evaluateStage6P0Gate({
    currentContent,
    candidate: editRes.markdown,
    knownProperNouns,
    lock: gateLock,
    verifyLock: true,
  })
  if (gate.blocked) {
    const reason = gate.reason ?? "p0_gate_blocked"
    return buildRolledBackResult(
      currentContent,
      knownProperNouns,
      reason,
      callbacks,
      gate,
      buildSpanEditReceiptEntries(restoredEdits, { status: "rejected", reason }),
    )
  }
  const overcorrectionDelta = compareOvercorrectionDelta(currentContent, editRes.markdown)
  const overcorrectionCheck = evaluateOvercorrectionRollback(currentContent, overcorrectionDelta)
  if (overcorrectionCheck.rollback) {
    const reason = overcorrectionCheck.reason!
    return buildRolledBackResult(
      currentContent,
      knownProperNouns,
      reason,
      callbacks,
      gate,
      buildSpanEditReceiptEntries(restoredEdits, { status: "rejected", reason }),
      overcorrectionDelta,
    )
  }
  return {
    content: editRes.markdown,
    mode: "span_edits",
    rolledBack: false,
    appliedEditsCount: editRes.applied.length,
    properNounCheck: gate.properNounCheck,
    metaLeakResult: gate.metaLeakResult,
    qualityGateReport: gate.qualityGateReport,
    semanticPreservation: gate.semanticPreservation,
    overcorrectionDelta,
    editReceipt: { contentSha256: "", edits: buildSpanEditReceiptEntries(restoredEdits) },
  }
}

const STAGE6_MALFORMED_JSON_RE =
  /^\s*(?:```(?:json)?\b|\[\s*\{|\{\s*"|\[\s*"(?:original|replacement|edits))|"(?:original_text|replacement_text|original|replacement|edits)"\s*:/i

function detectStage6MalformedJsonPlainText(raw: string): string | null {
  if (STAGE6_MALFORMED_JSON_RE.test(raw.trim())) {
    return "malformed_or_truncated_json_output"
  }
  return null
}

function applyStage6PlainTextTrack(params: {
  readonly currentContent: string
  readonly comparisonBaseline?: string
  readonly raw: string
  readonly knownProperNouns: readonly string[]
  readonly lock: PreserveLock | null
  readonly callbacks: DeepChapterGenerationCallbacks
  readonly wasPartial?: boolean
}): Stage6PolishResult {
  const { currentContent, comparisonBaseline, raw, knownProperNouns, lock, callbacks, wasPartial } = params
  const baseline = comparisonBaseline ?? currentContent
  const candidate = lock ? lock.restore(raw) : raw
  const structuralReject = detectStage6MalformedJsonPlainText(raw)
  const gate = evaluateStage6P0Gate({
    currentContent: baseline,
    candidate,
    knownProperNouns,
    lock,
    verifyLock: Boolean(!wasPartial && lock && lock.spans.length > 0),
  })
  if (structuralReject || gate.blocked) {
    const reason = structuralReject ?? gate.reason ?? "p0_gate_blocked"
    return buildRolledBackResult(
      currentContent,
      knownProperNouns,
      reason,
      callbacks,
      gate,
      [{
        id: "plain-text-1",
        before: currentContent.slice(0, 120),
        after: candidate.slice(0, 120),
        rule: "plain_text_compat",
        status: "rejected",
        reason,
      }],
    )
  }
  const overcorrectionDelta = compareOvercorrectionDelta(baseline, candidate)
  const overcorrectionCheck = evaluateOvercorrectionRollback(baseline, overcorrectionDelta)
  if (overcorrectionCheck.rollback) {
    const reason = overcorrectionCheck.reason!
    return buildRolledBackResult(
      currentContent,
      knownProperNouns,
      reason,
      callbacks,
      gate,
      [{
        id: "plain-text-1",
        before: currentContent.slice(0, 120),
        after: candidate.slice(0, 120),
        rule: "plain_text_compat",
        status: "rejected",
        reason,
      }],
      overcorrectionDelta,
    )
  }
  const unchanged = candidate === currentContent
  return {
    content: candidate,
    mode: "plain_text_compat",
    rolledBack: false,
    appliedEditsCount: 0,
    properNounCheck: gate.properNounCheck,
    metaLeakResult: gate.metaLeakResult,
    qualityGateReport: gate.qualityGateReport,
    semanticPreservation: gate.semanticPreservation,
    overcorrectionDelta,
    editReceipt: {
      contentSha256: "",
      edits: [{
        id: "plain-text-1",
        before: currentContent.slice(0, 120),
        after: candidate.slice(0, 120),
        rule: "plain_text_compat",
        status: unchanged ? "retained" : "applied",
      }],
    },
  }
}

export async function executeStage6SpanPolish(
  params: ExecuteStage6SpanPolishParams,
): Promise<Stage6PolishResult> {
  const {
    writingConfig,
    outlinePrompt,
    contextPrompt,
    taskBrief,
    currentContent,
    input,
    contextPack,
    callbacks,
    deps,
    signal,
    customDeAiSkill,
    userMemoryStore,
    lengthSpec,
    cachePrefix,
    canonPoolText,
    onPartial,
    watchdog,
  } = params
  assertNotAborted(signal, USER_ABORT_MESSAGE)

  const knownProperNouns = await collectStage6ProperNouns(
    input.projectPath,
    contextPack,
    params.knownProperNouns,
    input.chapterNumber,
  )
  const writingTaskExtra = resolveTaskExtraPrompt(input.novelConfig, "writing")
  const promptOverrides = await loadPromptOverridesStore(input.projectPath)
  const polishTemplateOverride = promptOverrides.overrides.deepChapterFinalPolish?.template
  const hasTemplateOverride = Boolean(polishTemplateOverride?.trim())
  const proseForLock = stripEmbeddedStateDeltaFence(currentContent)
  const lock = hasTemplateOverride
    ? null
    : lockProtectedSpans(proseForLock, { extraProperNouns: knownProperNouns })
  const promptContentInput = lock ? lock.maskedText : currentContent
  const stylePreservationBlock = buildStage6StylePreservationBlock(
    params.writingStyleContext ?? contextPack.writingStyle,
    params.structureProfile,
  )
  const extraInstructions = buildStage6ExtraInstructions(writingTaskExtra, lock, stylePreservationBlock)

  callbacks.onThinking?.(
    formatStageThinking(STAGE6_STAGE_TITLE, "正在进行最后一遍简单审查，去除复读、机械套话和 AI 味。"),
  )
  let receivedPartial = false
  const trackedOnPartial = onPartial
    ? (reason: string) => {
        receivedPartial = true
        onPartial(reason)
      }
    : undefined
  const raw = await collectModelText(
    writingConfig,
    [{
      role: "user",
      content: buildDeepChapterFinalPolishPrompt(
        outlinePrompt,
        contextPrompt,
        taskBrief,
        promptContentInput,
        input.userRequest,
        input.chapterNumber,
        input.goldenThreeChapter,
        customDeAiSkill,
        userMemoryStore,
        resolveDeAiGenre(input.genre ?? input.novelConfig.genre),
        extraInstructions,
        input.novelConfig.autoGenerateChapterTitle,
        polishTemplateOverride,
      ),
    }],
    deps,
    signal,
    (partial) => callbacks.onThinking?.(formatStageThinking(STAGE6_STAGE_TITLE, partial)),
    {
      max_tokens: lengthSpec.maxOutputTokens,
      temperature: getNovelRoleTemperature("polish"),
      promptCacheKey: buildPoolBCacheKey(input.projectPath), workspaceRole: "writing",
    },
    cachePrefix,
    trackedOnPartial,
    undefined,
    watchdog,
    canonPoolText,
  )
  assertNotAborted(signal, USER_ABORT_MESSAGE)

  const parsed = parseDeAiEditPlanChecked(raw)
  const outcome = parsed.ok
    ? applyStage6SpanEditsTrack({
        currentContent,
        edits: parsed.edits,
        knownProperNouns,
        lock,
        callbacks,
      })
    : applyStage6PlainTextTrack({
        currentContent,
        comparisonBaseline: proseForLock,
        raw,
        knownProperNouns,
        lock,
        callbacks,
        wasPartial: receivedPartial,
      })
  const contentSha256 = await computeContentSha256(outcome.content)
  return {
    ...outcome,
    editReceipt: {
      contentSha256,
      edits: outcome.editReceipt!.edits,
    },
  }
}

export interface ManualDraftStage6PolishParams {
  readonly projectPath: string
  readonly draftId: string
  readonly chapterName: string
  readonly currentContent: string
  readonly llmConfig: LlmConfig
  readonly novelConfig: NovelConfig
  readonly chapterNumber?: number
  readonly signal?: AbortSignal
  readonly onThinking?: (message: string) => void
  readonly deps?: DeepChapterGenerationDeps
}

export interface ManualDraftStage6PolishResult {
  readonly polishResult: Stage6PolishResult
  readonly draftUpdated: boolean
  readonly updatedDraftId?: string
  readonly updatedContent: string
}

function createEmptyManualPolishContextPack(chapterName: string): ContextPack {
  return {
    task: `Stage 6 局部精修：${chapterName}`,
    chapterGoal: "",
    outline: "",
    recentSummaries: [],
    previousChapterEnding: "",
    characterStates: "",
    soulDoc: "",
    characterAuras: "",
    cognitionStates: "",
    foreshadowingStates: "",
    timeline: "",
    relatedSettings: "",
    canonRules: "",
    writingStyle: "",
    searchResults: "",
    graphSearchResults: "",
    mustDo: "",
    mustAvoid: "",
    nextChapterAdvice: "",
    revisionDirectives: "",
  }
}

function createManualStage6Deps(): DeepChapterGenerationDeps {
  return {
    buildContextPack: async (_projectPath, task) => createEmptyManualPolishContextPack(task),
    contextPackToPrompt: () => "",
    reviewChapter,
    streamChat: createManagedStreamChat("Stage6ManualPolish"),
  }
}

/**
 * #196.2 UI/API 局部精修入口（严禁暴露为顶层 MCP 工具，严守 Draft-first 边界）：
 * 按需触发 `executeStage6SpanPolish`，若通过 P0 门控且产生有效润色改动，仅写回 `.qm-drafts` 新修订草稿
 * （状态为 `unassessed`，关联 `parentDraftId`），绝不直写正式章节文件。
 */
export async function runManualDraftStage6Polish(
  params: ManualDraftStage6PolishParams,
): Promise<ManualDraftStage6PolishResult> {
  const writingConfig = resolveOptionalRoleModel(params.llmConfig, params.novelConfig, "polish")
  const contextPack = createEmptyManualPolishContextPack(params.chapterName)
  const lengthSpec = resolveChapterLengthSpec(params.novelConfig?.chapterTargetChars)
  const polishResult = await executeStage6SpanPolish({
    writingConfig,
    outlinePrompt: "",
    contextPrompt: "",
    taskBrief: `对草稿《${params.chapterName}》执行 Stage 6 原位局部去 AI 味精修，仅修补机械套话与复读，不改剧情事实。`,
    currentContent: params.currentContent,
    input: {
      projectPath: params.projectPath,
      userRequest: `局部精修草稿：${params.chapterName}`,
      chapterNumber: params.chapterNumber,
      llmConfig: writingConfig,
      novelConfig: params.novelConfig,
    },
    contextPack,
    callbacks: { onThinking: params.onThinking },
    deps: params.deps ?? createManualStage6Deps(),
    signal: params.signal,
    lengthSpec,
  })
  const changed = !polishResult.rolledBack && polishResult.content !== params.currentContent
  if (!changed) {
    return {
      polishResult,
      draftUpdated: false,
      updatedContent: params.currentContent,
    }
  }
  const savedDraft = await writeDraft(params.projectPath, params.chapterName, polishResult.content, {
    parentDraftId: params.draftId,
    adoptionGate: "unassessed",
    sourceConversationId: "stage6-manual-polish",
  })
  return {
    polishResult,
    draftUpdated: true,
    updatedDraftId: savedDraft.id,
    updatedContent: polishResult.content,
  }
}
