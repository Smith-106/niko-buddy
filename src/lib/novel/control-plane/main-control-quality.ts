/**
 * 主控 Agent 的真实 LLM 依赖装配（quality deps + 深章流水线）。
 *
 * 拆出独立模块的理由：
 * - `main-control.ts` 只负责编排与边界，不该关心「评分走哪个模型」；
 * - 真实调用需要 novelMode / provider 配置 / 上下文包，属于应用侧装配职责；
 * - 单测与真实联调可分别注入。
 *
 * Draft-first 不受影响：score_chapter 只读；revise_chapter 在 content 模式下只返回文本不落盘，
 * 在 draftId 模式下派生新的 pending 草稿（仍需用户确认后才采纳写入正式章）；
 * run_chapter_workflow 的草稿同样只落 pending，不直写正式章节与正式记忆。
 */
import type { QualityToolDeps } from "@/lib/agent/tools/score-chapter"
import type { RunDeepChapterGeneration } from "@/lib/agent/tools/run-chapter-workflow"
import type { LlmConfig } from "@/types/app-config"
import { sha256Text } from "@/lib/context-hub/fingerprint"
import { buildPoolBCacheKey } from "@/lib/prompt-cache-key"
import {
  buildCanonPoolSystemBlock,
  buildProjectCanonPool,
  type ProjectCanonPool,
} from "@/lib/stable-prefix"
import type { ChatMessage } from "@/lib/llm-providers"
import { runSixDimensionReview, reviewChapterDimension, SIX_REVIEW_DIMENSIONS } from "../review/dimension-review-adapter"
import { readChapterDraftById, writeDraft } from "../chapter/draft-manager"
import type { ContextPack } from "../context/context-engine"
import { renderCanonRulesBaseForStablePrefix } from "../context/context-engine-prompt"
import { streamChatManaged } from "@/lib/llm-stream"

export interface MainControlQualityOptions {
  projectPath: string
  llmConfig: LlmConfig
  /** 目标章节号：用于取对应上下文包；缺省走「六维审查第?章」。 */
  chapterNumber?: number
  signal?: AbortSignal
  /**
   * 已知上下文包：给了就走「逐维 reviewChapterDimension」直评（仍是真实 LLM，只是不重建上下文包）。
   * 主控已经持有上下文（例如刚读完章节）时可避免重复检索；缺省走 runSixDimensionReview 全链。
   */
  contextPack?: ContextPack
  /** 测试注入：替代真实六维审查。 */
  review?: (args: { projectPath: string; content: string; chapterNumber?: number }) => Promise<Record<string, number>>
  /** 测试注入：替代真实重写调用。 */
  rewrite?: (content: string, brief: string) => Promise<string>
}

const REVISE_SYSTEM_PROMPT = `你是章节定向重写器。只按给定 brief 修改，未提到的维度一律保持原样：
不得增删情节事实、不得改人物设定、不得改动章节标题与序号，不得压缩或扩张篇幅到用户未要求的范围。
直接输出重写后的正文全文，不要输出解释、不要包裹代码块。`

import { stripCodeFence } from "../chapter/chapter-typography"

/** 去掉模型偶尔包上的 ``` 代码围栏（真源在 chapter-typography，此处再导出保持既有引用面）。 */
export { stripCodeFence }

const CORE_SCORE_DIMENSIONS = new Set(["consistency", "continuity"])

/**
 * 真实六维评分：走既有 `runSixDimensionReview`（每维一个 LLM 调用 + 上下文包）。
 * 无可用模型或非小说模式时该函数返回空对象——此时如实报错，不静默造分。
 * DEF-016: 严禁把 `executionFailed: true` 的占位 0 分当作真实评分，
 * 核心维度执行失败或有效覆盖不足时 fail-closed 报错，防止触发伪 0 分重写风暴或 1/6 伪高分放行。
 */
async function realSixDimScore(options: MainControlQualityOptions, content: string): Promise<Record<string, number>> {
  const results = await runSixDimensionReview({
    projectPath: options.projectPath,
    chapterContent: content,
    chapterNumber: options.chapterNumber,
    llmConfig: options.llmConfig,
    signal: options.signal,
  })
  const dims: Record<string, number> = {}
  const failedDimensions: string[] = []
  for (const [key, result] of Object.entries(results)) {
    if (!result) continue
    if (result.executionFailed === true) {
      failedDimensions.push(key)
      continue
    }
    if (Number.isFinite(result.score)) dims[key] = result.score
  }
  if (Object.keys(dims).length === 0) {
    const suffix = failedDimensions.length > 0 ? `（执行失败维度：${failedDimensions.join("、")}）` : ""
    throw new Error(`六维评分无结果：请检查模型可用性与小说模式是否开启${suffix}`)
  }
  const coreFailed = failedDimensions.filter((key) => CORE_SCORE_DIMENSIONS.has(key))
  const attemptedCount = Object.keys(dims).length + failedDimensions.length
  if (
    coreFailed.length > 0
    || (failedDimensions.length > 0 && Object.keys(dims).length < Math.ceil((attemptedCount * 2) / 3))
  ) {
    throw new Error(
      `六维评分不完整（核心维度失败或覆盖不足 ${Object.keys(dims).length}/${attemptedCount}，失败维度：${failedDimensions.join("、")}）`,
    )
  }
  return dims
}

function buildCanonPoolFromPack(contextPack?: ContextPack): ProjectCanonPool | undefined {
  if (!contextPack) return undefined
  const canonRulesBase = renderCanonRulesBaseForStablePrefix(contextPack)
  return canonRulesBase ? buildProjectCanonPool({ canonRulesBase }) : undefined
}

/**
 * 构造热池 B 定向改稿消息：
 * - 若有 ProjectCanonPool，将其作为 system[0] BP1 缓存块（与写作/审校逐字节共享）；
 * - 待改正文前置为 user[0]（cacheControl: true），修改要求 brief 后置为非缓存块 user[1]。
 */
export function buildReviseMessages(
  content: string,
  brief: string,
  canonPool?: ProjectCanonPool,
): ChatMessage[] {
  const canonBlock = buildCanonPoolSystemBlock(canonPool)
  const systemContent: ChatMessage["content"] = canonBlock
    ? [canonBlock, { type: "text", text: REVISE_SYSTEM_PROMPT }]
    : REVISE_SYSTEM_PROMPT
  return [
    { role: "system", content: systemContent },
    {
      role: "user",
      content: [
        { type: "text", text: `待改正文：\n${content}\n\n`, cacheControl: true },
        { type: "text", text: `修改要求（brief）：\n${brief}` },
      ],
    },
  ]
}

/** 真实定向重写：一次非流式聚合的聊天调用，只返回文本。 */
async function realRevise(options: MainControlQualityOptions, content: string, brief: string): Promise<string> {
  let text = ""
  let failure: Error | undefined
  const canonPool = buildCanonPoolFromPack(options.contextPack)
  const messages = buildReviseMessages(content, brief, canonPool)
  await streamChatManaged(
    options.llmConfig,
    messages,
    {
      onToken: (token) => {
        text += token
      },
      onDone: () => {},
      onError: (error) => {
        failure = error
      },
    },
    options.signal,
    {
      promptCacheKey: buildPoolBCacheKey(options.projectPath), workspaceRole: "revise",
    },
    { source: "MainControlQuality" },
  )
  if (failure) throw failure
  const revised = stripCodeFence(text)
  if (!revised.trim()) throw new Error("定向重写返回空文本")
  return revised
}

/**
 * 逐维真实评分（给定上下文包）：不重建上下文包，先单路预热第 1 维写入共享前缀缓存，
 * 再以 2 并发 worker 执行剩余 5 维；一维失败不影响其它维，全部失败时如实报错。
 */
async function scoreWithContextPack(
  options: MainControlQualityOptions & { contextPack: ContextPack },
  content: string,
): Promise<Record<string, number>> {
  const dimensions = Object.values(SIX_REVIEW_DIMENSIONS)
  const canonPool = buildCanonPoolFromPack(options.contextPack)
  const reviewCacheKey = buildPoolBCacheKey(options.projectPath)
  const outcomes: PromiseSettledResult<{ score: number; executionFailed?: boolean }>[] = new Array(dimensions.length)
  const runAt = async (index: number) => {
    try {
      const result = await reviewChapterDimension({
        llmConfig: options.llmConfig,
        contextPack: options.contextPack,
        chapterContent: content,
        dimension: dimensions[index],
        signal: options.signal,
        ...(canonPool ? { canonPool } : {}),
        promptCacheKey: reviewCacheKey,
      })
      outcomes[index] = { status: "fulfilled", value: result }
    } catch (reason) {
      outcomes[index] = { status: "rejected", reason }
    }
  }
  // 1 路预热写入缓存，再 2 并发限流跑剩余维度
  if (dimensions.length > 0) {
    await runAt(0)
  }
  let cursor = 1
  const worker = async () => {
    while (cursor < dimensions.length) {
      const index = cursor++
      await runAt(index)
    }
  }
  if (dimensions.length > 1) {
    await Promise.all([worker(), worker()])
  }
  const dims: Record<string, number> = {}
  const failedKeys: string[] = []
  const failures: string[] = []
  outcomes.forEach((outcome, index) => {
    const key = dimensions[index].key
    if (
      outcome.status === "fulfilled"
      && outcome.value
      && outcome.value.executionFailed !== true
      && Number.isFinite(outcome.value.score)
    ) {
      dims[key] = outcome.value.score
    } else {
      failedKeys.push(key)
      failures.push(
        outcome.status === "rejected"
          ? `${key}: ${String(outcome.reason)}`
          : outcome.value?.executionFailed === true
            ? `${key}: 执行失败`
            : `${key}: 无分数`,
      )
    }
  })
  if (Object.keys(dims).length === 0) {
    throw new Error(`六维评分无结果：${failures.slice(0, 2).join("；") || "所有维度均无分数"}`)
  }
  const coreFailed = failedKeys.filter((key) => CORE_SCORE_DIMENSIONS.has(key))
  const minCoverage = Math.ceil((dimensions.length * 2) / 3)
  if (coreFailed.length > 0 || Object.keys(dims).length < minCoverage) {
    throw new Error(
      `六维评分不完整（核心维度失败或覆盖不足 ${Object.keys(dims).length}/${dimensions.length}）：${failures.slice(0, 3).join("；")}`,
    )
  }
  return dims
}

/** 构造注入主控 Agent 的 quality deps（真实 LLM 版）。 */
export function createMainControlQualityDeps(options: MainControlQualityOptions): QualityToolDeps {
  return {
    scoreChapter: (content) => {
      if (options.review) {
        return options.review({ projectPath: options.projectPath, content, chapterNumber: options.chapterNumber })
      }
      if (options.contextPack) return scoreWithContextPack({ ...options, contextPack: options.contextPack }, content)
      return realSixDimScore(options, content)
    },
    reviseChapter: (content, brief) =>
      options.rewrite ? options.rewrite(content, brief) : realRevise(options, content, brief),
    loadDraft: async (draftId) => {
      const draft = await readChapterDraftById(options.projectPath, draftId)
      if (!draft) return null
      return {
        id: draft.id,
        chapterName: draft.chapterName,
        content: draft.content,
        sha256: await sha256Text(draft.content),
        revisionRound: draft.revisionRound,
      }
    },
    saveRevisedDraft: async ({ parentDraftId, chapterName, content, revisionRound }) => {
      const saved = await writeDraft(options.projectPath, chapterName, content, {
        parentDraftId,
        revisionRound,
        sourceConversationId: "main-control:revise_chapter",
      })
      return {
        id: saved.id,
        chapterName: saved.chapterName,
        sha256: await sha256Text(saved.content),
        words: saved.content.length,
        revisionRound: saved.revisionRound ?? revisionRound,
      }
    },
  }
}

/**
 * 取深章流水线入口。共识模式开启且配了写作模型组时用共识版，否则用单模型版；
 * 动态 import 保证关闭状态零额外模块加载。
 */
export async function resolveDeepChapterRunner(options: {
  consensusEnabled?: boolean
  consensusWritingModels?: readonly string[]
}): Promise<RunDeepChapterGeneration> {
  const consensus =
    Boolean(options.consensusEnabled) && (options.consensusWritingModels ?? []).some((m) => m.trim().length > 0)
  if (consensus) {
    const { runDeepChapterGenerationConsensus } = await import("../pipeline/consensus-writing")
    return runDeepChapterGenerationConsensus
  }
  const { runDeepChapterGeneration } = await import("../chapter/deep-chapter-generation")
  return runDeepChapterGeneration
}
