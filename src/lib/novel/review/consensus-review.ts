import type { LlmConfig, NovelConfig } from "@/types/app-config"
import type { ContextPack } from "@/lib/novel/context/context-engine"
import { isRequestCancelledError } from "@/lib/llm-client"
import type { ProjectCanonPool } from "@/lib/stable-prefix"
import {
  reviewChapterDimension,
  type SixReviewDimensionDefinition,
} from "./dimension-review-adapter"
import type { LiteraryGoldAnchor } from "../de-ai/literary-gold-scale"
import {
  aggregateReviewDimension,
  anonymousId,
  buildConsensusCanonDigest,
  type ReviewConsensusOutcome,
  type SameModelFamilyWarning,
} from "../pipeline/consensus-aggregate"
export type { SameModelFamilyWarning } from "../pipeline/consensus-aggregate"
import { logger, toErrorMessage } from "@/lib/utils"
import { CONSENSUS_DEBATE_ROUNDS_MAX, DEFAULT_NOVEL_CONFIG } from "@/lib/novel-config-defaults"

import { hasUsableLlm } from "@/lib/has-usable-llm"

/**
 * 审查共识执行器（consensus feature，consensusEnabled=true 旁路）：
 * 每维 N 模型并行独立评 → debateRounds 轮匿名互看（A/B/C）再评 →
 * 纯函数聚合（consensus-aggregate）出单维终值，接回既有六维门控。
 * 门控优先级 Consistency(P0)>Anti-AI(P1)>Quality(P2) 不因此改变。
 *
 * 注：本模块与 dimension-review-adapter 为函数级循环互调（ESM 顶层无互调执行，
 * 运行时安全），换取复用 parseDimensionReviewResult / buildDimensionReviewPrompt
 * 而不复制审查 prompt/解析逻辑。
 */

export interface DimensionConsensusOptions {
  models: LlmConfig[]
  dimension: SixReviewDimensionDefinition
  contextPack: ContextPack
  chapterContent: string
  debateRounds: number
  signal?: AbortSignal
  novelConfig?: NovelConfig
  goldAnchors?: LiteraryGoldAnchor[]
  goldReadinessHint?: string
  /** R2-W09 / R2-REV-004：透传 Track B skill hook 软提示片段（首轮 + 辩论轮同步）。 */
  skillHookPromptFragments?: readonly string[]
  /** Phase 1：审查阶段可信内置运行时技能提示片段（空串时零行为变化）。 */
  reviewSkillsPrompt?: string
  /** DISC-010-R1：审查阶段不可信项目/链接/上传技能片段，隔离至 user 消息侧。 */
  reviewUntrustedSkillsPrompt?: string
  /** Phase 1：审查上下文 token 上限（缺省时零行为变化）。 */
  contextTokenBudget?: number
  /** P1 热池 B：项目级共享只读正典热池（BP1，首轮与辩论轮逐字节一致）。 */
  canonPool?: ProjectCanonPool
  promptCacheKey?: string
  traceRunId?: string
  /** W1-4 additive: 写作模型名，用于检测写审同家族自评盲区（缺省回退 novelConfig.polishModel） */
  writerModel?: string
}

const MODEL_FAMILY_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["claude", /(?:^|[/:_\-\s])(claude|anthropic)(?:$|[/:_\-\s0-9])/i],
  ["gpt", /(?:^|[/:_\-\s])(gpt|chatgpt|openai|o1|o3|o4)(?:$|[/:_\-\s0-9])/i],
  ["deepseek", /(?:^|[/:_\-\s])deepseek(?:$|[/:_\-\s0-9])/i],
  ["gemini", /(?:^|[/:_\-\s])gemini(?:$|[/:_\-\s0-9])/i],
  ["qwen", /(?:^|[/:_\-\s])(qwen|qwq)(?:$|[/:_\-\s0-9])/i],
  ["glm", /(?:^|[/:_\-\s])(glm|chatglm|zhipu)(?:$|[/:_\-\s0-9])/i],
  ["kimi", /(?:^|[/:_\-\s])(kimi|moonshot)(?:$|[/:_\-\s0-9])/i],
  ["minimax", /(?:^|[/:_\-\s])(minimax|abab)(?:$|[/:_\-\s0-9])/i],
  ["llama", /(?:^|[/:_\-\s])llama(?:$|[/:_\-\s0-9])/i],
  ["mistral", /(?:^|[/:_\-\s])(mistral|mixtral|codestral)(?:$|[/:_\-\s0-9])/i],
  ["grok", /(?:^|[/:_\-\s])grok(?:$|[/:_\-\s0-9])/i],
  ["doubao", /(?:^|[/:_\-\s])(doubao|seed)(?:$|[/:_\-\s0-9])/i],
]

/** 将模型名归一化为厂商/模型家族标识（如 claude / gpt / deepseek / gemini / qwen）。 */
export function normalizeModelFamily(modelName: string | undefined | null): string | null {
  const trimmed = modelName?.trim()
  if (!trimmed) return null
  for (const [family, re] of MODEL_FAMILY_PATTERNS) {
    if (re.test(trimmed)) return family
  }
  return null
}

/**
 * 检测写作模型与审阅模型是否同家族（非阻断提醒，建议跨家族交叉评审以降低自评盲区）。
 */
export function detectSameModelFamilyWarning(
  writerModel: string | undefined | null,
  reviewModels: readonly (string | undefined | null)[],
): SameModelFamilyWarning | null {
  const writerFamily = normalizeModelFamily(writerModel)
  if (!writerFamily) return null

  const validReviewModels = reviewModels
    .map((m) => m?.trim() ?? "")
    .filter((m) => m.length > 0)
  if (validReviewModels.length === 0) return null

  const matchedModels = validReviewModels.filter((m) => normalizeModelFamily(m) === writerFamily)
  if (matchedModels.length === 0) return null

  const allSameFamily = matchedModels.length === validReviewModels.length
  const message = allSameFamily
    ? `写作模型与全部审阅模型同属 ${writerFamily} 家族（${matchedModels.join("、")}），可能存在同族自评盲区，建议配置跨家族审阅模型。`
    : `部分审阅模型（${matchedModels.join("、")}）与写作模型同属 ${writerFamily} 家族，建议优先引入跨家族评审席位。`
  return {
    writerFamily,
    matchedModels,
    allSameFamily,
    message,
  }
}

const DEBATE_SYSTEM_PROMPT =
  "你是专业网文审稿编辑，当前只负责多评审共识辩论中你这一席的重新评分。输出必须使用中文。"
const CONSENSUS_ABORT_MESSAGE = "已停止生成"

/** 辩论轮附加段：展示其他席位的匿名评分与理由（不含身份信息），可选注入有界正典摘要，明确沿用上方同一 JSON schema。 */
function buildDebateSection(
  ballots: { anonymousId: string; score: number; summary: string }[],
  selfId: string,
  canonDigest?: string,
): string {
  const others = ballots
    .filter((b) => b.anonymousId !== selfId)
    .map((b) => `- 评审${b.anonymousId}：${b.score} 分 —— ${b.summary}`)
  const digestBlock = canonDigest?.trim()
    ? `\n\n【正典约束摘要（互评对齐基线）】\n${canonDigest.trim()}`
    : ""
  return `

【多模型共识辩论】其他独立评审对本维度的匿名意见：
${others.join("\n")}${digestBlock}

辩论裁决说明：综合参考他席匿名意见后重新独立裁决，保持上文同一 JSON 输出 schema，仅输出最终 JSON 对象（不要输出额外解释、标题或 markdown 代码块）。若你维持原判，请在 summary 中重申你的评分与理由；若意见改变，请说明被说服的关键依据。`
}

/**
 * 单维共识：N 路并行独立评审 → debateRounds 轮匿名辩论 → 聚合。
 * 任一独立评审失败（parse/stream）→ 整维抛错（外层 buildFailedDimensionResult 路径处理）；
 * 辩论轮复用 reviewChapterDimension（保持 system 与 user[0] 与首轮逐字节一致，他席票只进非缓存后缀）；
 * 辩论轮单席位非取消失败 → 该席位沿用上一轮票（降级容错）；取消信号立即中止并上抛。
 * models 长度为 1 时直通（无辩论），与单模型行为等价。
 */
export async function runDimensionConsensus(options: DimensionConsensusOptions): Promise<ReviewConsensusOutcome> {
  const {
    models,
    dimension,
    contextPack,
    chapterContent,
    debateRounds,
    signal,
    novelConfig,
    goldAnchors,
    goldReadinessHint,
    skillHookPromptFragments,
    reviewSkillsPrompt,
    reviewUntrustedSkillsPrompt,
    contextTokenBudget,
    canonPool,
    promptCacheKey,
    traceRunId,
  } = options
  if (signal?.aborted) throw new Error(CONSENSUS_ABORT_MESSAGE)
  const usable = models.filter((m) => hasUsableLlm(m))
  if (usable.length === 0) throw new Error(`${dimension.label}共识模型均不可用`)

  const canonDigest = buildConsensusCanonDigest(contextPack)

  // 第 1 轮：N 路独立评审（静默，不串台 callbacks）
  const firstRound = await Promise.all(
    usable.map(async (llmConfig) =>
      reviewChapterDimension({
        llmConfig,
        contextPack,
        chapterContent,
        dimension,
        signal,
        novelConfig,
        goldAnchors,
        goldReadinessHint,
        skillHookPromptFragments,
        reviewSkillsPrompt,
        reviewUntrustedSkillsPrompt,
        contextTokenBudget,
        ...(canonPool ? { canonPool } : {}),
        ...(promptCacheKey ? { promptCacheKey } : {}),
        ...(traceRunId ? { traceRunId } : {}),
      }),
    ),
  )
  let ballots = firstRound.map((r, i) => ({
    anonymousId: anonymousId(i),
    score: r.score,
    status: r.status,
    summary: r.summary,
    issues: r.issues,
  }))

  // 辩论轮：互看匿名意见再评（单模型直通不辩论；显式 0 跳过辩论，上限与配置唯一真源 CONSENSUS_DEBATE_ROUNDS_MAX 对齐；DEF-055）
  const effectiveDebateRounds =
    typeof debateRounds === "number" && Number.isFinite(debateRounds)
      ? Math.min(CONSENSUS_DEBATE_ROUNDS_MAX, Math.max(0, Math.floor(debateRounds)))
      : DEFAULT_NOVEL_CONFIG.consensusDebateRounds
  for (let round = 0; round < effectiveDebateRounds && ballots.length > 1; round++) {
    if (signal?.aborted) throw new Error(CONSENSUS_ABORT_MESSAGE)
    const nextBallots = await Promise.all(
      usable.map(async (llmConfig, i) => {
        const seat = anonymousId(i)
        try {
          if (signal?.aborted) throw new Error(CONSENSUS_ABORT_MESSAGE)
          const debated = await reviewChapterDimension({
            llmConfig,
            contextPack,
            chapterContent,
            dimension,
            signal,
            novelConfig,
            goldAnchors,
            goldReadinessHint,
            skillHookPromptFragments,
            reviewSkillsPrompt,
            reviewUntrustedSkillsPrompt,
            contextTokenBudget,
            ...(canonPool ? { canonPool } : {}),
            debateSuffix: `\n\n${DEBATE_SYSTEM_PROMPT}${buildDebateSection(ballots, seat, canonDigest)}`,
            skipJsonRepair: true,
            ...(promptCacheKey ? { promptCacheKey } : {}),
            ...(traceRunId ? { traceRunId } : {}),
          })
          if (signal?.aborted) throw new Error(CONSENSUS_ABORT_MESSAGE)
          return {
            anonymousId: seat,
            score: debated.score,
            status: debated.status,
            summary: debated.summary,
            issues: debated.issues,
          }
        } catch (err) {
          if (signal?.aborted || (err instanceof Error && isRequestCancelledError(err))) {
            throw err instanceof Error ? err : new Error(toErrorMessage(err))
          }
          // 降级容错：该席位沿用上一轮票（IMT-ODX-01: 补日志，失败席位/轮次可观测）
          logger.warn(
            "Consensus Review",
            `辩论席位 ${seat} 第 ${round + 1} 轮失败，沿用上轮票: ${toErrorMessage(err)}`,
          )
          return ballots[i]!
        }
      }),
    )
    ballots = nextBallots
  }

  const outcome = aggregateReviewDimension(dimension.key, ballots)
  const writerModel = options.writerModel ?? novelConfig?.polishModel
  const sameModelFamilyWarning = detectSameModelFamilyWarning(
    writerModel,
    usable.map((m) => m.model),
  )
  return sameModelFamilyWarning
    ? { ...outcome, sameModelFamilyWarning }
    : outcome
}
