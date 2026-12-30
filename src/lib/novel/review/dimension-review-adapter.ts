/**
 * 六维审查调度说明：
 * - 1 路预热 + 5 路并发：runSixDimensionReview 先选 1 个共享主模型且非机械短路的维度完成首轮调用，
 *   写入共享前缀（system + user[0] cacheControl）缓存，再以 Promise.all 并发其余 5 维，
 *   消除 6 路同时冷启动导致的 5× 缓存写溢价，同时将总墙钟控制在 ~2×LLM（而非全串行 6×LLM）。
 * - 容错隔离：单维内部逐项 try/catch + buildFailedDimensionResult，预热路失败不阻断其余 5 维。
 * - UI 顺序约束：并发结算后按原始 keys（缺省 SIX_REVIEW_DIMENSION_ORDER）重排 settled，
 *   后续按序回填 results 并触发 onDimensionResult / onDimensionThinking，确保 UI 恒为规范六维顺序。
 */
import { streamChat, streamChatWithFailover, combineAbortSignals, type StreamCallbacks } from "@/lib/llm-client"
import type { ChatMessage } from "@/lib/llm-providers"
import { buildPoolBCacheKey } from "@/lib/prompt-cache-key"
import {
  buildCanonPoolSystemBlock,
  buildProjectCanonPool,
  type ProjectCanonPool,
} from "@/lib/stable-prefix"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { getWikiStorePort } from "../host-port"

import { logger, toErrorMessage } from "@/lib/utils"
import { buildContextPack, type ContextPack } from "../context/context-engine"
import { renderCanonRulesBaseForStablePrefix } from "../context/context-engine-prompt"
import { assertBlindReviewIsolation } from "./blind-review-isolation"
import { buildMeasurementFingerprint } from "../pipeline/measurement-fingerprint"
import { createLiteraryExperimentProtocol } from "../kernel/literary-experiment-protocol"
import { getNovelRoleTemperature, resolveNovelModel, resolveOptionalRoleModel } from "../tools/model-resolver"
import { resolveTaskExtraPrompt } from "../pipeline/task-customization"
import { appendTaskExtraSection } from "../chapter/deep-chapter-prompts"
import { RUNTIME_SKILL_UNTRUSTED_SYSTEM_NOTICE, partitionResolvedRuntimeSkills } from "../skills/runtime-skill-resolver"
import {
  assessGoldScaleReadiness,
  loadGoldScaleMaterials,
  type LiteraryGoldAnchor,
} from "../de-ai/literary-gold-scale"
import type { WorkflowConfig } from "../control-plane/workflow-config-store"
import { resolveEffectivePipelineRecipe, type PipelineRecipeV1, type ResolvedPipelineRecipe } from "../control-plane/pipeline-recipe"
import {
  createAvoidAiMechanicalSlopHook,
  createCedSoftReportHook,
  createDeAiDualPassHook,
  createGoldScaleReadinessHook,
  createStatisticalAiSignatureHook,
  runNovelSkillHooks,
  type NovelSkillHook,
} from "../skills/novel-skill-hooks"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import type { NovelReviewResult } from "./review-adapter"
import type { BookStructureProfile } from "../book-analysis/types"
import { createReviewThinkingPublisher } from "./review-thinking-publisher"

// M10-3 切片：结果解析 / 评分判定纯逻辑块已迁至 ./dimension-result-scoring（纯函数零 IO 零 LLM）。
// 对外 export 的符号名与签名不变（下方 re-export 保 import 面）；本模块内部经同目录 import 回用。
import {
  buildFailedDimensionResult,
  deriveScoreVerdict,
  DIM_TO_GATE_TYPE,
  DimParseError,
  formatDimensionThinking,
  isDimensionJsonParseFailure,
  parseDimensionReviewResult,
  validateDimensionScoreBand,
} from "../kernel/dimension-result-scoring"
import {
  DIMENSION_REVIEW_JSON_SCHEMA,
  MECHANICAL_SCORER_LABEL,
  SIX_REVIEW_DIMENSIONS,
  SIX_REVIEW_DIMENSION_ORDER,
  buildDimensionSpecificPromptSuffix,
  buildSharedDimensionReviewPrefix,
  isCanonAuditDimension,
  severityForIssue,
  toCedContinuityFindings,
  verifyEvidenceCitations,
} from "./dimension-review-helpers"
export { DIM_TO_GATE_TYPE, DimParseError, deriveDimensionStatusFromScore, deriveScoreVerdict, minimalReworkSet, minimalReworkSetFromDimensionIssues, normalizeDimensionScore, validateDimensionScoreBand } from "../kernel/dimension-result-scoring"
export type { MinimalReworkIssue, ScoreDerivedVerdict } from "../kernel/dimension-result-scoring"
export {
  DIMENSION_REVIEW_JSON_SCHEMA,
  MECHANICAL_SCORER_LABEL,
  SIX_REVIEW_DIMENSIONS,
  SIX_REVIEW_DIMENSION_ORDER,
  buildDimensionReviewPrompt,
  buildDimensionSpecificPromptSuffix,
  buildRecipeReviewContextBlock,
  buildSharedDimensionReviewPrefix,
  getCachedDimensionResults,
  summarizeScoringModels,
  verifyEvidenceCitations,
} from "./dimension-review-helpers"
export type { ScoringModelSummary } from "./dimension-review-helpers"

export type SixReviewDimensionKey = "thrill" | "consistency" | "pacing" | "character" | "continuity" | "pull"
export type DimensionReviewStatus = "error" | "high" | "medium" | "low" | "pass"

export interface SixReviewDimensionDefinition {
  key: SixReviewDimensionKey
  label: string
  objective: string
  stages: string[]
  checks: string[]
}

export interface DimensionReviewIssue extends NovelReviewResult {
  dimensionKey: SixReviewDimensionKey
  impact?: string
  rewriteTarget?: string
}

export interface DimensionReviewResult {
  dimensionKey: SixReviewDimensionKey
  score: number
  status: DimensionReviewStatus
  summary: string
  thinking: string
  issues: DimensionReviewIssue[]
  /**
   * 打这个分的评分模型（单模型为模型名；共识为 `consensus:` + 模型列表；机械短路为
   * `mechanical`）。不同评分模型的分数排序可能差很多，混排前必须看这个字段。
   * 可选：旧版本写入的历史结果没有该字段。
   */
  model?: string
  /**
   * R2-W04：执行层失败标记（网络中断/超时/模型 JSON 无法解析等非文学评分失败）。
   * 为 true 时 `score: 0` 仅为占位值，门控折叠发非阻断 warning，禁止走 score-floor error 驱动伪修复。
   */
  executionFailed?: boolean
  /** Wave C: STYLE-07 读者沉浸三问结构化字段（可选）。 */
  style07Immersion?: import("./style07-immersion").Style07ImmersionChecks
}

export interface DimensionReviewCallbacks {
  onThinking?: (dimensionKey: SixReviewDimensionKey, thinking: string) => void
}

export interface SixDimensionReviewCallbacks {
  onDimensionProgress?: (dimensionKey: SixReviewDimensionKey, progress: string) => void
  onDimensionThinking?: (dimensionKey: SixReviewDimensionKey, thinking: string) => void
  onDimensionResult?: (dimensionKey: SixReviewDimensionKey, result: DimensionReviewResult) => void
  /** M0: ContextPack fingerprint for UI / Track B instrument identity. */
  onMeasurementFingerprint?: (fp: import("../pipeline/measurement-fingerprint").MeasurementFingerprint) => void
}

/**
 * F-003 (ANL-010 C1): flatten the 6-dimension review result map into the
 * NovelReviewResult[] shape that deep-chapter-generation.ts's 18→3 fold
 * consumes. Each dimension's issues are tagged with the dimension key via
 * DIM_TO_GATE_TYPE so `resolveDecisionGateKey` buckets them into the correct
 * gate (character → consistency gate, NOT quality). The 6 dims were
 * previously generated by runSixDimensionReview but orphaned — they never
 * reached reviewResults (deep-chapter-generation.ts had no import; verified
 * grep-zero-match pre-F-003). This converter is the wiring point.
 *
 * Severity mapping: a DimensionReviewResult with status "error" yields
 * severity "error" (blocking); status "high"/"medium" yield "warning"
 * (route to stage-5 repair via collectRepairIssues); status "low"/"pass"
 * yield "info". The dimension's own issue severities (when present) are
 * preserved per-issue.
 */
export function dimensionResultsToReviewResults(
  dimensionResults: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>,
  chapterBody?: string,
): NovelReviewResult[] {
  const out: NovelReviewResult[] = []
  for (const key of SIX_REVIEW_DIMENSION_ORDER) {
    const result = dimensionResults[key]
    if (!result) continue
    const reviewType = DIM_TO_GATE_TYPE[key]
    // R2-W04：执行层失败（超时/流断/JSON 解析异常）发可见非阻断 warning，
    // 不把占位 score=0 送入 score-floor 硬伤 error 触发伪修复；真实 score=0（executionFailed!==true）仍按硬伤阻断。
    if (result.executionFailed === true) {
      const detail = result.summary.trim() || `${SIX_REVIEW_DIMENSIONS[key].label}审查执行失败`
      out.push({
        severity: "warning",
        type: reviewType,
        message: `[6-dim 执行失败·非阻断] ${detail}`,
        evidence: "",
        relatedMemory: "dimension-execution-failed",
        suggestion: result.issues[0]?.suggestion || "请检查模型设置后重新审查此维度。",
      })
      continue
    }
    let droppedEvidenceCount = 0
    // §GAP-88-02 score 派生 error 下限：举证扣减后有效分落入硬伤档（≤4）时，
    // 该维按 error 处理 —— 模型只打分，是否阻断由系统按有效分裁定。
    const scoreErrorFloor = (): NovelReviewResult["severity"] | null => {
      const effective = Math.max(0, result.score - droppedEvidenceCount)
      return deriveScoreVerdict(effective) === "error" ? "error" : null
    }
    const dimStartLen = out.length
    if (result.issues.length > 0) {
      for (const issue of result.issues) {
        // F-001 (v2.6 Tier1 must): mechanical evidence citation verification.
        // Check each issue's evidence against the chapter body; on failure
        // downgrade severity to "warning" and backfill the nearest fragment.
        // §GAP-88-03 (ainovel 强制举证硬门): 有 chapterBody（真实正文可对）
        // 时，空 evidence 或校验失败的 issue 不计入门控（跳过，不再回填
        // warning 占位），且该维 score 按 1 分/条扣减下限 0（出口条款机械
        // 执行）。error 级 issue 校验失败同样跳过：不可信的阻断不断章（防误
        // 修订，对齐 parseFailed 语义）。无 chapterBody（旧调用/单元凭空
        // evidence）时沿用旧语义保留 issue，避免误杀。
        let severity: NovelReviewResult["severity"] = severityForIssue(result.status, issue.severity)
        let evidence = issue.evidence || ""
        let evidenceDropped = false
        // §GAP-88-03 举证作用域纪律：仅在生产链传入 chapterBody（真实章节
        // 正文）时做机械举证校验。单元测试凭空构造 evidence（如 "ex"）无
        // 正文可对，不应误杀 —— 无 chapterBody 时沿用旧语义（保留 issue，
        // 不扣分），硬门只在真实正文可得时生效。
        if (chapterBody) {
          if (evidence) {
            const verification = verifyEvidenceCitations(evidence, chapterBody)
            if (!verification.passed) {
              evidenceDropped = true
            }
          } else {
            // 空 evidence = 无举证：硬门直接丢弃（旧回填 warning 占位语义废止）
            evidenceDropped = true
          }
        }
        if (evidenceDropped) {
          droppedEvidenceCount += 1
          continue
        }
        // §GAP-88-02：举证扣减后有效分落入硬伤档 → 该 issue 升 error（系统裁定）。
        if (deriveScoreVerdict(Math.max(0, result.score - droppedEvidenceCount)) === "error") {
          severity = "error"
        }
        out.push({
          severity,
          // Override the issue's `type` with the gate-bucketed type so the
          // fold routes correctly. Keep the dimension key in the message
          // prefix for traceability.
          type: reviewType,
          message: `[${result.summary || key}] ${issue.message || ""}`.trim(),
          evidence,
          relatedMemory: issue.relatedMemory || "",
          suggestion: issue.suggestion || "",
        })
      }
      // §GAP-88-03 全丢弃回退：有 issue 但举证校验全部丢弃时，本维不能零
      // finding 沉默（否则门控以为该维未评审）。按无 issue 出口条款结算：
      // 有效分 <8.5 → warning 出口 finding（含举证丢弃计数），有效分落入
      // 硬伤档 → 补 error 级 score-floor finding 保持阻断可见。
      if (out.length === dimStartLen && droppedEvidenceCount > 0) {
        const effectiveScore = Math.max(0, result.score - droppedEvidenceCount)
        const exitViolation =
          deriveScoreVerdict(effectiveScore) !== "info" ||
          (result.score < 8.5 && !result.summary.trim())
        out.push({
          severity: exitViolation ? "warning" : "info",
          type: reviewType,
          message: `${SIX_REVIEW_DIMENSIONS[key].label}：${result.summary || "pass"} (score ${result.score}, 举证丢弃${droppedEvidenceCount}条有效${effectiveScore})`,
          evidence: "",
          relatedMemory: "",
          suggestion: exitViolation ? "对照档位行为定义补足检查项兑现或下调分数。" : "",
        })
        const bandFinding = validateDimensionScoreBand(key, result.score, result.status)
        if (bandFinding) out.push(bandFinding)
        if (scoreErrorFloor() === "error") {
          out.push({
            severity: "error",
            type: reviewType,
            message: `[${result.summary || key}] 维度有效分 ${effectiveScore} 落入硬伤档`,
            evidence: "",
            relatedMemory: "score-floor",
            suggestion: "返修正文或重审该维度。",
          })
        }
      }
    } else {
      // Dimension produced no issues — emit an info-level summary so the
      // gate still records that the dimension was reviewed.
      // §GAP-88-02 出口条款机械执行：无 issue 但有效分 <8.5 → warning（含举证
      // 扣减后的有效分），summary 未列未兑现项同样 warning —— 无举证不给高分。
      // 顺序：摘要 finding 始终首位（守旧 spec results[0] 摘要不变量），档位
      // 不一致 finding 追加其后。
      const effectiveScore = Math.max(0, result.score - droppedEvidenceCount)
      const exitViolation =
        deriveScoreVerdict(effectiveScore) !== "info" ||
        (result.score < 8.5 && !result.summary.trim())
      out.push({
        severity: exitViolation ? "warning" : "info",
        type: reviewType,
        message: `${SIX_REVIEW_DIMENSIONS[key].label}：${result.summary || "pass"} (score ${result.score}${droppedEvidenceCount > 0 ? `, 举证丢弃${droppedEvidenceCount}条有效${effectiveScore}` : ""})`,
        evidence: "",
        relatedMemory: "",
        suggestion: exitViolation ? "对照档位行为定义补足检查项兑现或下调分数。" : "",
      })
      const bandFinding = validateDimensionScoreBand(key, result.score, result.status)
      if (bandFinding) out.push(bandFinding)
      // score 下限 error 但零 issue：维度自身状态权威（CORR-010），补 error
      // finding 使 collectBlockingIssues 可见 —— 否则高分零举证可绕过阻断。
      const floor = scoreErrorFloor()
      if (floor === "error") {
        out.push({
          severity: "error",
          type: reviewType,
          message: `[${result.summary || key}] 维度有效分 ${effectiveScore} 落入硬伤档`,
          evidence: "",
          relatedMemory: "score-floor",
          suggestion: "返修正文或重审该维度。",
        })
      }
    }
  }
  return out
}

function formatStyleStructureReviewGuard(
  writingStyleContext?: string,
  structureProfile?: BookStructureProfile | string,
): string {
  const parts: string[] = []
  if (writingStyleContext?.trim()) {
    parts.push(`目标仿写文风约束（只读·禁止以通用模板腔洗白，不得覆盖 P0 一致性硬门）：\n${writingStyleContext.trim().slice(0, 1200)}`)
  }
  if (typeof structureProfile === "string" && structureProfile.trim()) {
    parts.push(`参考结构画像（只读）：\n${structureProfile.trim().slice(0, 800)}`)
  } else if (structureProfile && typeof structureProfile === "object") {
    const tpl = structureProfile.desensitizedTemplate
    const summary = [tpl?.volumeArcTemplate, tpl?.hookDistributionGuide].filter(Boolean).join("；")
    const beatNote = structureProfile.chapterBeats.length > 0 ? `已分析 ${structureProfile.chapterBeats.length} 章微节奏` : ""
    parts.push(`参考结构画像（只读）：${summary || beatNote || "遵循既定章内张力与钩子节奏"}`)
  }
  return parts.length > 0 ? `\n\n【只读文风与结构保护】\n${parts.join("\n")}` : ""
}

export async function reviewChapterDimension({
  llmConfig,
  contextPack,
  chapterContent,
  dimension,
  callbacks = {},
  signal,
  novelConfig,
  goldAnchors,
  goldReadinessHint,
  skillHookPromptFragments,
  reviewSkillsPrompt,
  reviewUntrustedSkillsPrompt,
  contextTokenBudget,
  promptCacheKey,
  traceRunId,
  canonPool,
  debateSuffix,
  skipJsonRepair,
  pipelineRecipe,
  writingStyleContext,
  structureProfile,
}: {
  llmConfig: LlmConfig
  contextPack: ContextPack
  chapterContent: string
  dimension: SixReviewDimensionDefinition
  callbacks?: DimensionReviewCallbacks
  signal?: AbortSignal
  /**
   * ISS-20260709-023 (DC-7) 渐进式 DI: 缺省回退 useWikiStore 保持向后兼容。
   */
  novelConfig?: NovelConfig
  /** Track B gold anchors for thril/pull prompt injection. */
  goldAnchors?: LiteraryGoldAnchor[]
  goldReadinessHint?: string
  /** Track B skill hook fragments (coexist with goldAnchors). */
  skillHookPromptFragments?: readonly string[]
  /** Phase 1：审查阶段可信内置运行时技能提示片段（空串时零行为变化）。 */
  reviewSkillsPrompt?: string
  /** DISC-010-R1：审查阶段不可信项目/链接/上传技能片段，强制隔离至 role: "user" 共享前缀块。 */
  reviewUntrustedSkillsPrompt?: string
  /** Phase 1：可选审查上下文 token 上限（缺省 undefined，零行为变化）。 */
  contextTokenBudget?: number
  promptCacheKey?: string
  traceRunId?: string
  /** P1 热池 B：项目级共享只读正典热池（BP1，跨写/审/改逐字节恒定）。 */
  canonPool?: ProjectCanonPool
  /** P1 共识辩论轮附加后缀（拼接在 user 非缓存后缀末尾，保持 system 与 user[0] 零漂移）。 */
  debateSuffix?: string
  /** 辩论轮等容错调用可关闭二次 JSON 修复请求，解析失败直接上抛由外层降级。 */
  skipJsonRepair?: boolean
  pipelineRecipe?: ResolvedPipelineRecipe | PipelineRecipeV1
  writingStyleContext?: string
  structureProfile?: BookStructureProfile | string
}): Promise<DimensionReviewResult> {
  callbacks.onThinking?.(dimension.key, formatDimensionThinking(dimension, "正在读取上下文..."))
  const hasCanonPool = Boolean(canonPool?.text)
  const sharedPrefix = buildSharedDimensionReviewPrefix(contextPack, chapterContent, {
    hardInjectEnabled: novelConfig?.hardInjectEnabled ?? novelConfig?.retrieval?.hardInjectEnabled,
    contextTokenBudget,
    ...(hasCanonPool ? { excludeCanonRulesBase: true } : {}),
  })
  const dimensionSuffix = buildDimensionSpecificPromptSuffix(dimension, {
    goldAnchors,
    goldReadinessHint,
    skillHookPromptFragments,
    pipelineRecipe,
  }) + formatStyleStructureReviewGuard(writingStyleContext, structureProfile)
  const effectiveSuffix = debateSuffix ? `${dimensionSuffix}${debateSuffix}` : dimensionSuffix
  const sharedPrefixWithUntrustedSkills = reviewUntrustedSkillsPrompt?.trim()
    ? `${sharedPrefix}\n\n${reviewUntrustedSkillsPrompt.trim()}`
    : sharedPrefix
  // #204.10：移除硬编码 cacheTtl: "5m"，使 6 维共享前缀在 1h 频道下自动继承 1h TTL
  const buildUserBlocks = (suffixText: string): ChatMessage["content"] => [
    { type: "text", text: `${sharedPrefixWithUntrustedSkills}\n\n`, cacheControl: true },
    { type: "text", text: suffixText },
  ]
  const hasUntrustedReviewSkills = Boolean(reviewUntrustedSkillsPrompt?.trim())

  // 单步结构化 JSON 主路径：一次流式调用同时产出分析与最终 JSON（将 6×2 压缩为 6×1）。
  const singleStepText = await runDimensionStage(
    llmConfig,
    dimension,
    buildUserBlocks(effectiveSuffix),
    callbacks,
    signal,
    novelConfig,
    reviewSkillsPrompt,
    promptCacheKey,
    traceRunId,
    hasUntrustedReviewSkills,
    canonPool,
  )
  try {
    return parseDimensionReviewResult(dimension, singleStepText, singleStepText)
  } catch (err) {
    if (skipJsonRepair || !isDimensionJsonParseFailure(err) || signal?.aborted) {
      throw err
    }
  }

  // 单次降级修复：仅在首轮输出纯分析未附有效 JSON 时触发一次补全，绝不循环重试。
  // BUG-19：首轮已完成高强度思考分析，二次补全仅为结构化 JSON 抽取，显式关闭 reasoning 并分配 4096 纯 JSON 预算，
  // 防止思考模型再次在 reasoning_content 中耗尽预算返回空串触发 DEF-032 误阻断。
  const repairSuffix = [
    effectiveSuffix,
    "",
    "阶段分析结果：",
    singleStepText,
    "",
    "最终 JSON：",
    "只输出最终 JSON 对象，不要输出解释、标题或 markdown。",
  ].join("\n")
  const finalText = await runDimensionStage(
    llmConfig,
    dimension,
    buildUserBlocks(repairSuffix),
    callbacks,
    signal,
    novelConfig,
    reviewSkillsPrompt,
    promptCacheKey,
    traceRunId,
    hasUntrustedReviewSkills,
    canonPool,
    { reasoningMode: "off", utilityRole: "extraction" },
  )
  return parseDimensionReviewResult(dimension, finalText, singleStepText)
}

function emitSixDimMeasurementFingerprint(
  _injectedNovelConfig: NovelConfig,
  llmConfigResolved: LlmConfig,
  contextPack: ContextPack,
  chapterContent: string,
  chapterNumber: number | undefined,
  callbacks: SixDimensionReviewCallbacks,
): void {
  // M0: attach measurement fingerprint for UI / logs (Track B instrument identity)
  try {
    const protocol = createLiteraryExperimentProtocol({
      model: llmConfigResolved.model || "unknown",
      samples: 1,
      label: `ui-six-dim-ch${chapterNumber ?? "?"}`,
      notes: ["UI six-dimension run fingerprint; N=1 is display-only not seal"],
    })
    const measurementFingerprint = buildMeasurementFingerprint({
      protocol,
      pack: contextPack,
      chapterText: chapterContent,
      packKind: "app-runtime-six-dimension",
    })
    callbacks.onMeasurementFingerprint?.(measurementFingerprint)
  } catch (err) {
    // ISS-20260709-025 PAT-IM2: 记诊断，控制流不变（指纹失败不阻断六维）。
    logger.warn("SixDim", "measurement fingerprint failed (non-fatal)", { error: toErrorMessage(err) })
  }
}

async function runSixDimPreReviewHooks(
  projectPath: string,
  chapterContent: string,
  chapterNumber: number | undefined,
  priorReviewResults?: NovelReviewResult[],
  workflowConfig?: WorkflowConfig | null,
): Promise<{
  goldAnchors: LiteraryGoldAnchor[]
  goldReadinessHint?: string
  skillHookPromptFragments: string[]
}> {
  let goldAnchors: LiteraryGoldAnchor[] = []
  let goldReadinessHint: string | undefined
  let skillHookPromptFragments: string[] = []
  try {
    const materials = await loadGoldScaleMaterials(projectPath)
    goldAnchors = materials.merged
    const readiness = assessGoldScaleReadiness({
      anchors: materials.anchors,
      exemplars: materials.exemplars,
    })
    goldReadinessHint = readiness.promptHint
    const localHooks: NovelSkillHook[] = []
    const addLocalHook = (label: string, factory: () => NovelSkillHook) => {
      try {
        localHooks.push(factory())
      } catch (err) {
        logger.warn("SixDim", `${label} hook build skipped (non-fatal)`, { error: toErrorMessage(err) })
      }
    }
    addLocalHook("gold readiness", () => createGoldScaleReadinessHook(readiness.promptHint))
    addLocalHook("avoid-ai slop", () => createAvoidAiMechanicalSlopHook({
      text: chapterContent,
      stages: ["pre_six_dim_review"],
    }))
    const cedFindings = toCedContinuityFindings(priorReviewResults, chapterNumber)
    addLocalHook("ced soft", () => createCedSoftReportHook({
      findings: cedFindings,
      textForWordCount: chapterContent,
      stages: ["pre_six_dim_review"],
    }))
    addLocalHook("de-ai dualpass", () => createDeAiDualPassHook({
      text: chapterContent,
      stages: ["pre_six_dim_review"],
    }))
    addLocalHook("statistical-ai-signature", () => createStatisticalAiSignatureHook({
      text: chapterContent,
      stages: ["pre_six_dim_review"],
    }))
    const hookCtx = await runNovelSkillHooks("pre_six_dim_review", {
      projectPath,
      chapterNumber,
      extraHooks: localHooks,
      ...(workflowConfig !== undefined ? { workflowConfig } : {}),
    })
    if (hookCtx.bag.promptFragments.length > 0) {
      skillHookPromptFragments = hookCtx.bag.promptFragments
    }
  } catch (err) {
    logger.warn("SixDimReview", "gold scale / skill hooks soft-failed", {
      error: toErrorMessage(err),
    })
  }
  return { goldAnchors, goldReadinessHint, skillHookPromptFragments }
}

async function resolveSixDimRuntimeSkills(
  projectPath: string,
  injectedNovelConfig: NovelConfig,
  llmConfigResolved: LlmConfig,
  contextPack: ContextPack,
): Promise<{ reviewSkillsPrompt: string; reviewUntrustedSkillsPrompt: string; reviewContextTokenBudget?: number }> {
  // Phase 1：在六维并行审查前单次解析审查阶段运行时技能，复用到全部维度与共识席位（零配置时短路为空串）
  let reviewSkillsPrompt = ""
  let reviewUntrustedSkillsPrompt = ""
  let reviewContextTokenBudget: number | undefined
  try {
    const {
      resolveRuntimeSkillsForStage,
      computeEffectiveContextTokenBudget,
    } = await import("../skills/runtime-skill-resolver")
    const resolvedReviewSkills = await resolveRuntimeSkillsForStage({
      projectPath,
      stage: "review",
      novelConfig: injectedNovelConfig,
      windowTokens: llmConfigResolved.maxContextSize,
      pack: contextPack,
    })
    const partitioned = partitionResolvedRuntimeSkills(resolvedReviewSkills)
    reviewSkillsPrompt = partitioned.trustedSystemSkills
    reviewUntrustedSkillsPrompt = partitioned.untrustedUserSkills
    if (
      resolvedReviewSkills.usedTokens > 0
      || (typeof injectedNovelConfig.contextTokenBudget === "number" && injectedNovelConfig.contextTokenBudget > 0)
    ) {
      reviewContextTokenBudget = computeEffectiveContextTokenBudget(
        injectedNovelConfig,
        llmConfigResolved,
        resolvedReviewSkills.usedTokens,
        28000,
      )
    }
  } catch (err) {
    logger.warn("Dimension Review", "审查阶段运行时技能解析失败（非阻断）", {
      error: toErrorMessage(err),
    })
  }
  return { reviewSkillsPrompt, reviewUntrustedSkillsPrompt, reviewContextTokenBudget }
}

function buildMechanicalContinuityShortCircuit(
  dimension: SixReviewDimensionDefinition,
  validMechanicalEntries: NovelReviewResult[],
  callbacks: SixDimensionReviewCallbacks,
) {
  const errorCount = validMechanicalEntries.filter((i) => i.severity === "error").length
  const warnCount = validMechanicalEntries.filter((i) => i.severity === "warning").length
  const mappedIssues: DimensionReviewIssue[] = validMechanicalEntries
    .filter((i) => i.severity === "error" || i.severity === "warning")
    .map((item) => ({ ...item, dimensionKey: "continuity" }))
  let shortCircuitScore = 10
  let shortCircuitStatus: DimensionReviewStatus = "pass"
  let shortCircuitSummary =
    "机械连续性引擎已前置检测 (consistency_mechanical), LLM continuity 维度短路省 token; 机械覆盖外语义矛盾仍需人工复核"
  if (errorCount > 0) {
    shortCircuitScore = Math.min(4, Math.max(0, 10 - errorCount * 3 - warnCount * 1))
    shortCircuitStatus = "error"
    shortCircuitSummary = `机械连续性引擎检出 ${errorCount} 处阻断级错误（另含 ${warnCount} 处警告），触发 Track A P0 阻断（score ${shortCircuitScore}）。`
  } else if (warnCount > 0) {
    shortCircuitScore = Math.max(5, Math.round((10 - warnCount * 1.5) * 10) / 10)
    shortCircuitStatus = shortCircuitScore > 7 ? "low" : "medium"
    shortCircuitSummary = `机械连续性引擎检出 ${warnCount} 处连续性警告，已按规则扣分（score ${shortCircuitScore}）。`
  }
  const shortCircuitResult: DimensionReviewResult = {
    dimensionKey: "continuity",
    score: shortCircuitScore,
    status: shortCircuitStatus,
    summary: shortCircuitSummary,
    thinking: formatDimensionThinking(
      dimension,
      `机械短路: 引擎已检休眠/缺席/逾期/死亡活跃 subtype（error=${errorCount}, warning=${warnCount}）`,
    ),
    issues: mappedIssues,
    model: MECHANICAL_SCORER_LABEL,
  }
  callbacks.onDimensionResult?.("continuity", shortCircuitResult)
  callbacks.onDimensionThinking?.("continuity", shortCircuitResult.thinking)
  return {
    key: "continuity" as SixReviewDimensionKey,
    result: shortCircuitResult,
    error: null as Error | null,
    model: MECHANICAL_SCORER_LABEL,
  }
}

async function evaluateSingleSixDimension(params: {
  key: SixReviewDimensionKey
  hasMechanicalContinuity: boolean
  validMechanicalEntries: NovelReviewResult[]
  injectedNovelConfig: NovelConfig
  resolvedBaseLlmConfig: LlmConfig
  llmConfigResolved: LlmConfig
  contextPack: ContextPack
  chapterContent: string
  signal?: AbortSignal
  goldAnchors: LiteraryGoldAnchor[]
  goldReadinessHint?: string
  skillHookPromptFragments: string[]
  reviewSkillsPrompt: string
  reviewUntrustedSkillsPrompt: string
  reviewContextTokenBudget?: number
  reviewCacheKey: string
  traceRunId?: string
  canonPool?: ProjectCanonPool
  pipelineRecipe?: ResolvedPipelineRecipe
  writingStyleContext?: string
  structureProfile?: BookStructureProfile | string
  callbacks: SixDimensionReviewCallbacks
}) {
  const {
    key,
    hasMechanicalContinuity,
    validMechanicalEntries,
    injectedNovelConfig,
    resolvedBaseLlmConfig,
    llmConfigResolved,
    contextPack,
    chapterContent,
    signal,
    goldAnchors,
    goldReadinessHint,
    skillHookPromptFragments,
    reviewSkillsPrompt,
    reviewUntrustedSkillsPrompt,
    reviewContextTokenBudget,
    reviewCacheKey,
    traceRunId,
    canonPool,
    pipelineRecipe,
    writingStyleContext,
    structureProfile,
    callbacks,
  } = params
  const dimension = SIX_REVIEW_DIMENSIONS[key]
  if (key === "continuity" && hasMechanicalContinuity) {
    return buildMechanicalContinuityShortCircuit(dimension, validMechanicalEntries, callbacks)
  }
  let dimModelLabel = llmConfigResolved.model || "unknown"
  try {
    const dimLlmConfig = isCanonAuditDimension(key)
      ? (injectedNovelConfig.canonAuditModel?.trim()
          ? resolveNovelModel(resolvedBaseLlmConfig, injectedNovelConfig, "canon_audit")
          : resolveOptionalRoleModel(llmConfigResolved, injectedNovelConfig, "canon_audit"))
      : llmConfigResolved
    dimModelLabel = dimLlmConfig.model || "unknown"
    const result = await reviewChapterDimension({
      llmConfig: dimLlmConfig,
      contextPack,
      chapterContent,
      dimension,
      signal,
      novelConfig: injectedNovelConfig,
      goldAnchors,
      goldReadinessHint,
      skillHookPromptFragments,
      ...(reviewSkillsPrompt ? { reviewSkillsPrompt } : {}),
      ...(reviewUntrustedSkillsPrompt ? { reviewUntrustedSkillsPrompt } : {}),
      ...(reviewContextTokenBudget !== undefined ? { contextTokenBudget: reviewContextTokenBudget } : {}),
      ...(canonPool ? { canonPool } : {}),
      ...(pipelineRecipe ? { pipelineRecipe } : {}),
      ...(writingStyleContext ? { writingStyleContext } : {}),
      ...(structureProfile ? { structureProfile } : {}),
      promptCacheKey: reviewCacheKey,
      ...(traceRunId ? { traceRunId } : {}),
      callbacks: {
        onThinking: (dimensionKey, thinking) => {
          callbacks.onDimensionThinking?.(dimensionKey, thinking)
        },
      },
    })
    return { key, result: { ...result, model: dimModelLabel }, error: null as Error | null, model: dimModelLabel }
  } catch (error) {
    // F-003 (ISS-20260705-020): distinguish JSON parse failure from runtime/stream error.
    return { key, result: null, error: error as Error, model: dimModelLabel }
  }
}

function pickWarmupDimensionIndex(
  keys: readonly SixReviewDimensionKey[],
  hasMechanicalContinuity: boolean,
  novelConfig: NovelConfig,
): number {
  if (keys.length <= 1) return -1
  const nonShortCircuitIndices: number[] = []
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i] === "continuity" && hasMechanicalContinuity) continue
    nonShortCircuitIndices.push(i)
  }
  if (nonShortCircuitIndices.length <= 1) return -1
  const hasCustomCanonAuditModel = Boolean(
    novelConfig.canonAuditModel?.trim() || novelConfig.taskModels?.canonAudit?.trim(),
  )
  const preferred = nonShortCircuitIndices.find((idx) => {
    const key = keys[idx]!
    return !hasCustomCanonAuditModel || !isCanonAuditDimension(key)
  })
  return preferred ?? nonShortCircuitIndices[0] ?? -1
}

export interface RunSixDimensionReviewParams {
  projectPath: string
  chapterContent: string
  chapterNumber?: number
  dimensionKeys?: SixReviewDimensionKey[]
  callbacks?: SixDimensionReviewCallbacks
  signal?: AbortSignal
  llmConfig?: LlmConfig
  novelConfig?: NovelConfig
  novelMode?: boolean
  priorReviewResults?: NovelReviewResult[]
  contextPack?: ContextPack
  traceRunId?: string
  workflowConfig?: WorkflowConfig | null
  volumeId?: string | number
  writingStyleContext?: string
  structureProfile?: BookStructureProfile | string
}

export async function runSixDimensionReview(
  params: RunSixDimensionReviewParams,
): Promise<Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>> {
  const {
    projectPath, chapterContent, chapterNumber, dimensionKeys, callbacks = {}, signal,
    llmConfig, novelConfig, novelMode, priorReviewResults, contextPack: injectedContextPack,
    traceRunId, workflowConfig, volumeId, writingStyleContext, structureProfile,
  } = params
  const injectedNovelConfig = novelConfig ?? getWikiStorePort().getState().novelConfig
  const resolvedBaseLlmConfig = llmConfig ?? getWikiStorePort().getState().llmConfig
  const llmConfigResolved = resolveNovelModel(resolvedBaseLlmConfig, injectedNovelConfig, "review")
  const resolvedNovelMode = novelMode ?? getWikiStorePort().getState().novelMode
  if (!hasUsableLlm(llmConfigResolved) || !resolvedNovelMode) {
    logger.warn("Dimension Review", "6-dimension review skipped due to unusable LLM or non-novel mode", { hasUsableLlm: hasUsableLlm(llmConfigResolved), novelMode: resolvedNovelMode, chapterNumber })
    return {}
  }

  // ISS-20260713-002 + R2-W09: 复用调用方已传包；缺省现场构建时补全 DI 透传。
  const contextPack = injectedContextPack ?? await buildContextPack(
    projectPath, `六维审查第${chapterNumber || "?"}章`, chapterNumber,
    { novelConfig: injectedNovelConfig, llmConfig: resolvedBaseLlmConfig, novelMode: novelMode ?? true },
  )

  emitSixDimMeasurementFingerprint(injectedNovelConfig, llmConfigResolved, contextPack, chapterContent, chapterNumber, callbacks)
  const { goldAnchors, goldReadinessHint, skillHookPromptFragments } = await runSixDimPreReviewHooks(projectPath, chapterContent, chapterNumber, priorReviewResults, workflowConfig)
  const { reviewSkillsPrompt, reviewUntrustedSkillsPrompt, reviewContextTokenBudget } = await resolveSixDimRuntimeSkills(projectPath, injectedNovelConfig, llmConfigResolved, contextPack)

  const reviewCacheKey = buildPoolBCacheKey(projectPath)
  const canonRulesBase = renderCanonRulesBaseForStablePrefix(contextPack)
  const canonPool = canonRulesBase ? buildProjectCanonPool({ canonRulesBase }) : undefined
  const results: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>> = {}
  const keys = dimensionKeys ?? SIX_REVIEW_DIMENSION_ORDER
  callbacks.onDimensionProgress?.(keys[0], "六维审查并行启动")
  // W1-04 + R2-W09：机械先于语义短路 — 区分真实 error/warning/info 严重度，不再对真实错误记 10/pass。
  const mechanicalContinuityEntries = priorReviewResults?.filter((r) => r.type === "consistency_mechanical") ?? []
  const hasMechanicalDegraded = mechanicalContinuityEntries.some((r) => r.evidence === "engine_error" || r.evidence === "audit_error")
  const validMechanicalEntries = mechanicalContinuityEntries.filter(
    (r) => r.evidence !== "engine_error" && r.evidence !== "audit_error" && r.evidence !== "data_gap" && r.continuityMeta?.subtype !== "data_gap",
  )
  const hasMechanicalContinuity = !hasMechanicalDegraded && validMechanicalEntries.length > 0

  const evaluateDimension = (key: SixReviewDimensionKey) =>
    evaluateSingleSixDimension({
      key, hasMechanicalContinuity, validMechanicalEntries, injectedNovelConfig, resolvedBaseLlmConfig, llmConfigResolved,
      contextPack, chapterContent, signal, goldAnchors, goldReadinessHint, skillHookPromptFragments,
      reviewSkillsPrompt, reviewUntrustedSkillsPrompt, reviewContextTokenBudget, reviewCacheKey, traceRunId,
      canonPool, pipelineRecipe: resolveEffectivePipelineRecipe(workflowConfig, volumeId), writingStyleContext, structureProfile, callbacks,
    })

  // 1 路预热 + 5 路并发：先由单路写入共享前缀缓存，待其完成后再并发其余维度，消除 6 路冷并发的 5× 写溢价。
  const warmupIndex = pickWarmupDimensionIndex(keys, hasMechanicalContinuity, injectedNovelConfig)
  const settled = await settleDimensionsWithWarmup(keys, warmupIndex, evaluateDimension)
  for (const { key, result, error, model } of settled) {
    if (result) {
      results[key] = result
      callbacks.onDimensionResult?.(key, result)
      callbacks.onDimensionThinking?.(key, result.thinking)
    } else {
      const dimension = SIX_REVIEW_DIMENSIONS[key]
      const isParseFailure = error instanceof DimParseError || error instanceof SyntaxError
      results[key] = {
        ...buildFailedDimensionResult(
          dimension,
          isParseFailure
            ? new Error(`${dimension.label}审查返回的 JSON 无法解析：${error?.message}`)
            : (error ?? new Error("unknown error")),
        ),
        model: model || llmConfigResolved.model || "unknown",
      }
      callbacks.onDimensionResult?.(key, results[key]!)
      callbacks.onDimensionThinking?.(key, results[key]!.thinking)
    }
  }
  return results
}

export async function settleDimensionsWithWarmup<T>(
  keys: readonly SixReviewDimensionKey[],
  warmupIndex: number,
  evaluateDimension: (key: SixReviewDimensionKey) => Promise<T>,
): Promise<T[]> {
  if (warmupIndex < 0) {
    return Promise.all(keys.map(evaluateDimension))
  }
  const warmupResult = await evaluateDimension(keys[warmupIndex]!)
  const remainingEntries = keys
    .map((key, index) => ({ key, index }))
    .filter(({ index }) => index !== warmupIndex)
  const remainingResults = await Promise.all(
    remainingEntries.map(async ({ key, index }) => ({ index, settled: await evaluateDimension(key) })),
  )
  const settled = new Array<T>(keys.length)
  settled[warmupIndex] = warmupResult
  for (const item of remainingResults) {
    settled[item.index] = item.settled
  }
  return settled
}

export function buildDimensionReviewMessages(params: {
  novelConfig?: NovelConfig
  reviewSkillsPrompt?: string
  hasUntrustedReviewSkills?: boolean
  canonPool?: ProjectCanonPool
  userPrompt: ChatMessage["content"]
}): ChatMessage[] {
  const {
    novelConfig,
    reviewSkillsPrompt,
    hasUntrustedReviewSkills = false,
    canonPool,
    userPrompt,
  } = params
  // 保持六维共享的 system 消息逐字节一致（BP1 ProjectCanonPool + 通用审稿角色 + review extra + 可信内置技能），
  // 避免逐维度 label / universalRules 破坏 Anthropic 与 OpenAI 跨 6 维前缀缓存命中。
  const baseSystemText = appendTaskExtraSection(
    "你是专业网文审稿编辑，当前负责对指定维度开展独立审查。输出必须使用中文。",
    resolveTaskExtraPrompt(novelConfig, "review"),
  )
  const trustedSkillsText = reviewSkillsPrompt?.trim() ?? ""
  const systemParts = [
    baseSystemText,
    trustedSkillsText,
    hasUntrustedReviewSkills ? RUNTIME_SKILL_UNTRUSTED_SYSTEM_NOTICE : "",
  ].filter(Boolean)
  const canonBlock = buildCanonPoolSystemBlock(canonPool)
  const systemContent: ChatMessage["content"] = canonBlock
    ? [canonBlock, { type: "text" as const, text: systemParts.join("\n\n") }]
    : trustedSkillsText || hasUntrustedReviewSkills
      ? [{ type: "text" as const, text: systemParts.join("\n\n"), cacheControl: true }]
      : baseSystemText
  return [
    { role: "system", content: systemContent },
    { role: "user", content: userPrompt },
  ]
}

async function runDimensionStage(
  llmConfig: LlmConfig,
  dimension: SixReviewDimensionDefinition,
  userPrompt: ChatMessage["content"],
  callbacks: DimensionReviewCallbacks,
  signal?: AbortSignal,
  novelConfig?: NovelConfig,
  reviewSkillsPrompt?: string,
  promptCacheKey?: string,
  traceRunId?: string,
  hasUntrustedReviewSkills = false,
  canonPool?: ProjectCanonPool,
  stageOverrides?: {
    reasoningMode?: "off" | "low" | "medium" | "high"
    utilityRole?: "review" | "extraction"
  },
): Promise<string> {
  const messages = buildDimensionReviewMessages({
    novelConfig,
    reviewSkillsPrompt,
    hasUntrustedReviewSkills,
    canonPool,
    userPrompt,
  })
  assertBlindReviewIsolation(messages, canonPool?.text ? { canonPoolText: canonPool.text } : undefined)
  let result = ""
  let streamError: Error | null = null
  // 六维并行流式思考节流（200ms 窗口 + 12k 字符上限），消除 6 维并发 180-360 Hz 推流风暴。
  const thinkingPublisher = callbacks.onThinking
    ? createReviewThinkingPublisher({
        minIntervalMs: 200,
        publish: (thinking) => {
          callbacks.onThinking?.(dimension.key, formatDimensionThinking(dimension, thinking))
        },
      })
    : null
  const streamCallbacks: StreamCallbacks = {
    onToken: (token: string) => {
      result += token
      thinkingPublisher?.publish(result)
    },
    onDone: () => {
      thinkingPublisher?.flush()
    },
    onStatus: (msg: string) => logger.info("Dimension Review", msg),
    onError: (error: Error) => {
      const errorMessage = toErrorMessage(error)
      streamError = error instanceof Error ? error : new Error(errorMessage)
      // F-16 (CWE-532): message-only to avoid leaking provider request details.
      logger.error("Dimension Review", `${dimension.key} stream error`, { error: errorMessage })
    },
  }

  // ISS-20260709-049: thread an external AbortSignal down to the LLM stream so a
  // caller-side cancel (reviewChapter throw → 6-dim orphan) can cascade-abort
  // the in-flight dimension LLM call instead of letting it run to its 120s
  // timeout. combineAbortSignals merges the external signal with the internal
  // 120s timeout — either firing aborts the stream. Undefined external signal
  // falls back to the prior behavior (timeout-only), so existing callers
  // (start-six-dimension-review-run.ts manual UI trigger, no external signal)
  // are unaffected.
  const roleKey = isCanonAuditDimension(dimension.key) ? "canon_audit" : "review"
  const effectiveReasoningMode =
    stageOverrides?.reasoningMode
    ?? (novelConfig ?? getWikiStorePort().getState().novelConfig).reviewReasoningEffort
    ?? "high"
  const effectiveUtilityRole = stageOverrides?.utilityRole ?? "review"
  try {
    await (llmConfig.claudeCliFailoverEnabled === true && typeof streamChatWithFailover === "function" ? streamChatWithFailover : streamChat)(llmConfig, messages, streamCallbacks, combineAbortSignals(signal, AbortSignal.timeout(180000)), {
      temperature: getNovelRoleTemperature(roleKey),
      reasoning: { mode: effectiveReasoningMode },
      utilityRole: effectiveUtilityRole, workspaceRole: "review",
      jsonSchema: DIMENSION_REVIEW_JSON_SCHEMA,
      ...(promptCacheKey ? { promptCacheKey } : {}),
      ...(traceRunId ? { traceRunId } : {}),
    })
  } finally {
    thinkingPublisher?.flush()
  }
  // R2-W04：流式回调上报错误时必须显式抛出，禁止用截断残片继续解析或掩盖真实流错。
  if (streamError) throw streamError
  return result.trim()
}
