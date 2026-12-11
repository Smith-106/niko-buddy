// Copyright (c) 2024 Niko-hub contributors. MIT License.
import { DEFAULT_TIERED_SECTION_CHAR_BUDGETS, buildGoldenThreeChapterDirective, buildQmQuaiSystemPrompt, buildTaskDirective, computeEffectiveContextTokenBudget, resolveRuntimeSkillsForStage, resolveUnifiedDeAiRuntime } from "@/lib/novel"
import { RUNTIME_SKILL_UNTRUSTED_SYSTEM_NOTICE, partitionResolvedRuntimeSkills } from "@/lib/novel/skills"
import type { GoldenThreeChapterRequest } from "@/lib/novel/canon"
import type { TaskRouteResult } from "@/lib/novel/pipeline"
import { readFile } from "@/commands/fs"
import { searchWiki, tokenizeQuery } from "@/lib/search"
import { normalizePath, getFileName, getRelativePath } from "@/lib/path-utils"
import { getOutputLanguage, buildLanguageReminder } from "@/lib/output-language"
import { isGreeting } from "@/lib/greeting-detector"
import { computeContextBudget } from "@/lib/context-budget"
import {
  buildChatStablePrefix,
  composeStableSystemBlocks,
} from "@/lib/stable-prefix"
import { logger, toErrorMessage } from "@/lib/utils"
import { toast } from "@/lib/toast"
import i18n from "@/i18n"
import { useWikiStore, type LlmConfig } from "@/stores/wiki-store"
import type { ChatMessage as LLMMessage } from "@/lib/llm-client"
import { setLastQueryPages } from "./chat-shared"
import type { WikiProject } from "@/types/wiki"
import type { ContextPackReplayPanel } from "@/components/novel/context-pack-replay-panel"

export type AssembleChatContextResult =
  | {
      cancelled: true
      message: string
    }
  | {
      cancelled?: false
      systemMessages: LLMMessage[]
      queryRefs: { title: string; path: string }[]
      langReminder: string | undefined
      /** DISC-010-R1：不可信项目/链接/上传技能隔离在 user 消息侧，绝不进入 role: "system"。 */
      untrustedRuntimeSkills?: string
    }

export interface AssembleChatContextParams {
  text: string
  project: WikiProject | null
  novelMode: boolean
  effectiveTaskRoute: TaskRouteResult | null
  goldenThreeChapter: GoldenThreeChapterRequest | undefined
  dismantlingDirective: string
  llmConfig: LlmConfig
  /** 可选取消信号（R2-U06：装配期点击停止立即短路返回 cancelled）。 */
  signal?: AbortSignal
  requestSoulDialog: (summary: string) => Promise<boolean>
  setReplayContextPack: (pack: React.ComponentProps<typeof ContextPackReplayPanel>["pack"]) => void
}

function getAbortedResult(): AssembleChatContextResult {
  return {
    cancelled: true,
    message: i18n.t("chat.generationStopped"),
  }
}

const PAGE_PREFETCH_CONCURRENCY = 6

interface CandidatePage {
  title: string
  path: string
  priority: number
}

function trimIndexByRelevance(rawIndex: string, text: string, indexBudget: number): string {
  if (rawIndex.length <= indexBudget) return rawIndex
  const tokens = tokenizeQuery(text)
  const lines = rawIndex.split("\n")
  const keptLines: string[] = []
  let keptSize = 0
  for (const line of lines) {
    const isHeader = line.startsWith("##")
    const lower = line.toLowerCase()
    const isRelevant = tokens.some((t) => lower.includes(t))
    if (isHeader || isRelevant) {
      if (keptSize + line.length + 1 <= indexBudget) {
        keptLines.push(line)
        keptSize += line.length + 1
      }
    }
  }
  let index = keptLines.join("\n")
  /* v8 ignore next */
  if (index.length < rawIndex.length) {
    index += "\n\n[...index trimmed to relevant entries...]"
  }
  return index
}

async function prefetchCandidatePages(
  candidates: readonly CandidatePage[],
  signal?: AbortSignal,
): Promise<Map<string, string | null>> {
  const uniquePaths: string[] = []
  const seen = new Set<string>()
  for (const c of candidates) {
    if (!seen.has(c.path)) {
      seen.add(c.path)
      uniquePaths.push(c.path)
    }
  }
  const contents = new Map<string, string | null>()
  if (uniquePaths.length === 0) return contents

  let cursor = 0
  const workerCount = Math.min(PAGE_PREFETCH_CONCURRENCY, uniquePaths.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < uniquePaths.length) {
        if (signal?.aborted) return
        const idx = cursor
        cursor += 1
        const filePath = uniquePaths[idx]
        try {
          const raw = await readFile(filePath)
          contents.set(filePath, raw)
        } catch (err) {
          logger.warn("ChatPanel", "read wiki page failed during context assembly", {
            filePath,
            error: toErrorMessage(err),
          })
          contents.set(filePath, null)
        }
      }
    }),
  )
  return contents
}

type ContextEngineMod = typeof import("@/lib/novel/context-engine")
type PrefetchedContextPackOutcome =
  | {
      ok: true
      contextEngineMod: ContextEngineMod
      pack: Awaited<ReturnType<ContextEngineMod["buildContextPack"]>>
    }
  | {
      ok: false
      contextEngineMod?: ContextEngineMod
      stage: "import" | "build"
      error: unknown
    }

async function startNovelContextPackLoad(
  pp: string,
  text: string,
  chapterNumber: number | undefined,
  novelConfig: ReturnType<typeof useWikiStore.getState>["novelConfig"],
  llmConfig: LlmConfig,
): Promise<PrefetchedContextPackOutcome> {
  let contextEngineMod: ContextEngineMod
  try {
    contextEngineMod = await import("@/lib/novel/context-engine")
  } catch (error) {
    return { ok: false, stage: "import", error }
  }
  try {
    const pack = await contextEngineMod.buildContextPack(pp, text, chapterNumber, {
      novelMode: true,
      novelConfig,
      llmConfig,
    })
    return { ok: true, contextEngineMod, pack }
  } catch (error) {
    return { ok: false, contextEngineMod, stage: "build", error }
  }
}

function buildDegradedContextPack(
  contextEngineMod: ContextEngineMod,
  text: string,
): Awaited<ReturnType<ContextEngineMod["buildContextPack"]>> {
  const createEmpty =
    "createEmptyContextPackWithGap" in contextEngineMod
      ? (
          contextEngineMod as {
            createEmptyContextPackWithGap?: (
              task: string,
              ref: string,
              reason?: "datasource_error" | "budget_exceeded" | "tier_compressible" | "temporal_history_unavailable",
            ) => Awaited<ReturnType<ContextEngineMod["buildContextPack"]>>
          }
        ).createEmptyContextPackWithGap
      : undefined
  if (typeof createEmpty === "function") {
    return createEmpty(text, "chat_context_pack", "datasource_error")
  }
  return {
    task: text,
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
    gaps: [
      {
        type: "load_failed" as const,
        ref: "chat_context_pack",
        reason: "datasource_error" as const,
        originalLength: 0,
        retainedLength: 0,
      },
    ],
  }
}

/**
 * 装配聊天系统上下文（chat-panel 拆分 T6）。
 *
 * 包含：打招呼短路、资料库检索与预算裁剪（indexBudget / pageBudget / tryAddPage）、
 * 知识图谱 1-level 扩展、小说上下文包装配（buildContextPack、Soul 对话框确认、
 * contextPackToPrompt）、Prompt 缓存控制断点（@/lib/stable-prefix 的版本化稳定段
 * cacheControl + dynamicParts 动态段）、
 * 语言强制提醒（buildLanguageReminder）、Agent 章节修改定位增强（detectEditIntent）。
 *
 * 返回 `{ cancelled: true, message }` 时，由调用方在会话守卫内执行
 * finish + finalizeStream + delete abortControllersRef 并在 await 后直接 return。
 * 正常返回 `{ systemMessages, queryRefs, langReminder }`。
 */
export async function assembleChatContext(
  params: AssembleChatContextParams,
): Promise<AssembleChatContextResult> {
  const {
    text,
    project,
    novelMode,
    effectiveTaskRoute,
    goldenThreeChapter,
    dismantlingDirective,
    llmConfig,
    signal,
    requestSoulDialog,
    setReplayContextPack,
  } = params

  if (signal?.aborted) return getAbortedResult()

  const systemMessages: LLMMessage[] = []
  let queryRefs: { title: string; path: string }[] = []
  let langReminder: string | undefined
  let untrustedRuntimeSkills = ""

  const shouldUseQmQuaiSkill = effectiveTaskRoute != null && (
    effectiveTaskRoute.intent === "write_chapter" ||
    effectiveTaskRoute.intent === "continue_chapter" ||
    effectiveTaskRoute.intent === "rewrite_chapter"
  )
  let qmQuaiSystemPrompt = ""
  let deAiDiag: {
    source: "de-ai-skills-json" | "de-ai-skill-txt" | "scene-bundle" | "builtin"
    skillName?: string
    overrideCount: number
  } | undefined
  if (shouldUseQmQuaiSkill) {
    if (project) {
      const unifiedDeAi = await resolveUnifiedDeAiRuntime({
        projectPath: project.path,
        userRequest: text,
      }).catch(() => null)
      if (signal?.aborted) return getAbortedResult()
      qmQuaiSystemPrompt = buildQmQuaiSystemPrompt(unifiedDeAi?.skillPrompt ?? undefined)
      if (unifiedDeAi) {
        const ov = unifiedDeAi.tieredOverrides
        const overrideCount = ov
          ? Object.keys(ov.tierOverrides).length + ov.customEntries.length + ov.disabledTerms.length
          : 0
        deAiDiag = {
          source: unifiedDeAi.source,
          ...(unifiedDeAi.skillName ? { skillName: unifiedDeAi.skillName } : {}),
          overrideCount,
        }
      }
    } else {
      qmQuaiSystemPrompt = buildQmQuaiSystemPrompt()
      deAiDiag = { source: "builtin", overrideCount: 0 }
    }
  }
// Pure greetings ("hi", "你好", "嗨") don't warrant running the whole
// retrieval pipeline — it's slow, costs context, and drags in random
// wiki pages the user clearly didn't ask about. Short-circuit with a
// minimal system prompt and let the model reply conversationally.
const greetingOnly = isGreeting(text)
if (project && greetingOnly) {
  const outLang = getOutputLanguage(text)
  systemMessages.push({
    role: "system",
    content: [
      `你是项目「${project.name}」的资料库问答助手。`,
      "用户只是打了一个招呼，请用一两句话自然简短地回应。",
      "不要编造资料库内容，也不要假装已经检索过页面。如果用户想查询资料，请引导用户提出一个具体问题。",
      "",
      `请使用 ${outLang} 回复。`,
    ].join("\n"),
  })
  // Skip retrieval; queryRefs stays empty so no "Sources" chip is shown.
} else if (project) {
  const pp = normalizePath(project.path)
  const dataVersion = useWikiStore.getState().dataVersion

  // ── Budget allocation (see context-budget.ts) ─────────
  // Page budget scales with the LLM's context window; we now
  // also reserve ~15% as headroom for the response so the
  // model isn't truncated mid-sentence on a packed prompt.
  const {
    indexBudget: INDEX_BUDGET,
    pageBudget: PAGE_BUDGET,
    maxPageSize: MAX_PAGE_SIZE,
  } = computeContextBudget(llmConfig.maxContextSize)

  const shouldLoadNovelContext = Boolean(novelMode && project && effectiveTaskRoute)
  const novelConfigForPack = shouldLoadNovelContext ? useWikiStore.getState().novelConfig : undefined
  // 独立数据源并行拉取：index/purpose、searchWiki、知识图谱与小说上下文包无相互依赖，同时起飞缩短首字等待。
  const contextPackPromise = shouldLoadNovelContext && novelConfigForPack
    ? startNovelContextPackLoad(pp, text, effectiveTaskRoute!.chapterNumber, novelConfigForPack, llmConfig)
    : null

  const [rawIndex, purpose, searchResults, graphResult] = await Promise.all([
    readFile(`${pp}/wiki/index.md`).catch((err) => {
      logger.warn("ChatPanel", "read wiki index.md failed, continuing without index", { error: toErrorMessage(err) })
      return ""
    }),
    readFile(`${pp}/purpose.md`).catch((err) => {
      logger.warn("ChatPanel", "read purpose.md failed, continuing without purpose", { error: toErrorMessage(err) })
      return ""
    }),
    searchWiki(pp, text, {
      rerank: true,
      topK: 10,
      rerankPurpose: "用于聊天问答时挑选最值得注入上下文的知识页面。",
    }),
    import("@/lib/graph-relevance").then(async ({ buildRetrievalGraph, getRelatedNodes }) => ({
      graph: await buildRetrievalGraph(pp, dataVersion),
      getRelatedNodes,
    })),
  ])
  if (signal?.aborted) return getAbortedResult()

  // ── Phase 1: Tokenized search → top 10 ────────────────
  const topSearchResults = searchResults.slice(0, 10)

  // ── Trim index by relevance if over budget ─────────────
  const index = trimIndexByRelevance(rawIndex, text, INDEX_BUDGET)

  // ── Phase 2: Graph 1-level expansion ───────────────────
  // Note: Vector search (if enabled) is already merged into searchResults
  // by searchWiki() in search.ts — no duplicate code needed here.
  const { graph, getRelatedNodes } = graphResult
  const expandedIds = new Set<string>()
  const searchHitPaths = new Set(topSearchResults.map((r) => r.path))
  const graphExpansions: { title: string; path: string; relevance: number }[] = []

  for (const result of topSearchResults) {
    const fileName = getFileName(result.path)
    const nodeId = fileName.replace(/\.md$/, "")
    const related = getRelatedNodes(nodeId, graph, 3)
    for (const { node, relevance } of related) {
      if (relevance < 2.0) continue
      if (searchHitPaths.has(node.path)) continue
      if (expandedIds.has(node.id)) continue
      expandedIds.add(node.id)
      graphExpansions.push({ title: node.title, path: node.path, relevance })
    }
  }
  graphExpansions.sort((a, b) => b.relevance - a.relevance)

  // ── Phase 3 & 4: Page budget control ───────────────────
  let usedChars = 0
  type PageEntry = { title: string; path: string; content: string; priority: number }
  const relevantPages: PageEntry[] = []

  // 按 P0(标题命中) -> P1(正文命中) -> P2(图谱扩展) 去重保序，先限流并发预取，再严格按原优先级累加至 PAGE_BUDGET。
  const orderedCandidates: CandidatePage[] = []
  const candidateSeen = new Set<string>()
  const pushCandidate = (title: string, path: string, priority: number) => {
    if (candidateSeen.has(path)) return
    candidateSeen.add(path)
    orderedCandidates.push({ title, path, priority })
  }
  for (const r of topSearchResults) {
    if (r.titleMatch) pushCandidate(r.title, r.path, 0)
  }
  for (const r of topSearchResults) {
    if (!r.titleMatch) pushCandidate(r.title, r.path, 1)
  }
  for (const exp of graphExpansions) {
    pushCandidate(exp.title, exp.path, 2)
  }

  const prefetchedPages = await prefetchCandidatePages(orderedCandidates, signal)
  if (signal?.aborted) return getAbortedResult()

  const tryCommitRawPage = (title: string, filePath: string, priority: number, raw: string | null): boolean => {
    if (raw === null || usedChars >= PAGE_BUDGET) return false
    const relativePath = getRelativePath(filePath, pp)
    const truncated = raw.length > MAX_PAGE_SIZE
      ? raw.slice(0, MAX_PAGE_SIZE) + "\n\n[...truncated...]"
      : raw
    if (usedChars + truncated.length > PAGE_BUDGET) return false
    usedChars += truncated.length
    relevantPages.push({ title, path: relativePath, content: truncated, priority })
    return true
  }

  for (const candidate of orderedCandidates) {
    if (usedChars >= PAGE_BUDGET) break
    tryCommitRawPage(
      candidate.title,
      candidate.path,
      candidate.priority,
      prefetchedPages.get(candidate.path) ?? null,
    )
  }

  // P3: Overview fallback
  if (relevantPages.length === 0) {
    if (signal?.aborted) return getAbortedResult()
    const overviewPath = `${pp}/wiki/overview.md`
    try {
      const overviewRaw = await readFile(overviewPath)
      if (signal?.aborted) return getAbortedResult()
      tryCommitRawPage("Overview", overviewPath, 3, overviewRaw)
    } catch (err) {
      logger.warn("ChatPanel", "read wiki page failed during context assembly", {
        filePath: overviewPath,
        error: toErrorMessage(err),
      })
    }
  }
  if (signal?.aborted) return getAbortedResult()

  const pagesContext = relevantPages.length > 0
    ? relevantPages.map((p, i) =>
        `### [${i + 1}] ${p.title}\nPath: ${p.path}\n\n${p.content}`
      ).join("\n\n---\n\n")
    : "(No wiki pages found)"

  const pageList = relevantPages.map((p, i) =>
    `[${i + 1}] ${p.title} (${p.path})`
  ).join("\n")

  const outLang = getOutputLanguage(text)

  let novelContextPreamble = ""
  // G6：世界规则的项目级基线，进稳定缓存段（跨章字节一致才可能命中）。
  let stableCanonRulesBase = ""
  // Phase 1：运行时任务自定义技能独立槽位（跨章可复用、与 P1 去 AI 解耦）。
  let stableRuntimeSkills = ""
  if (shouldLoadNovelContext && contextPackPromise && novelConfigForPack && effectiveTaskRoute) {
    try {
      const taskDirective = buildTaskDirective(effectiveTaskRoute)
      const goldenDirective = buildGoldenThreeChapterDirective(goldenThreeChapter)
      const novelConfig = novelConfigForPack
      const outcome = await contextPackPromise
      if (signal?.aborted) return getAbortedResult()
      if (!outcome.ok && outcome.stage === "import") {
        throw outcome.error
      }
      const contextEngineMod = outcome.contextEngineMod!
      const { contextPackToPrompt, renderCanonRulesBaseForStablePrefix } = contextEngineMod
      let contextPack: Awaited<ReturnType<ContextEngineMod["buildContextPack"]>>
      if (outcome.ok) {
        contextPack = outcome.pack
      } else {
        const message = toErrorMessage(outcome.error)
        logger.warn("ChatPanel", "buildContextPack failed, degrading to empty pack", { error: message })
        toast.info(i18n.t("chat.contextPackDegraded"))
        contextPack = buildDegradedContextPack(contextEngineMod, text)
      }
      if (signal?.aborted) return getAbortedResult()
      // Wave C6: 接入 ContextPackReplayPanel —— 捕获本次装配结果供回放面板只读展示。
      setReplayContextPack(contextPack)
      if (contextPack.characterAuras.trim()) {
        const confirmed = await requestSoulDialog(contextPack.characterAuras)
        if (signal?.aborted) return getAbortedResult()
        if (!confirmed) {
          return {
            cancelled: true,
            message: i18n.t("chat.soulContextCancelled"),
          }
        }
      }
      // Phase 1：解析当前 Chat 任务配置的运行时技能（零配置时零 IO 返回空串），独立进入稳定前缀 runtimeSkills 槽位
      const resolvedChatSkills = await resolveRuntimeSkillsForStage({
        projectPath: pp,
        stage: "chat",
        novelConfig,
        taskIntent: effectiveTaskRoute?.intent,
        requestText: text,
        windowTokens: llmConfig.maxContextSize,
        pack: contextPack,
      })
      if (signal?.aborted) return getAbortedResult()
      const { trustedSystemSkills, untrustedUserSkills } = partitionResolvedRuntimeSkills(resolvedChatSkills)
      stableRuntimeSkills = untrustedUserSkills
        ? [trustedSystemSkills, RUNTIME_SKILL_UNTRUSTED_SYSTEM_NOTICE].filter(Boolean).join("\n\n")
        : trustedSystemSkills
      untrustedRuntimeSkills = untrustedUserSkills
      // Phase 1-3 回放诊断透出：把运行时技能、De-AI 来源、书规和激活预设写入 replay 快照
      const runtimeDiagnostics = {
        ...(novelConfig.activeCraftPresetId ? { activeCraftPresetId: novelConfig.activeCraftPresetId } : {}),
        bookRulesActive: Boolean(
          contextPack.canonRulesBase?.includes("## 书籍治理规则")
          || contextPack.canonRulesBase?.includes("【书籍治理规则】")
          || contextPack.canonRules?.includes("## 书籍治理规则")
          || contextPack.canonRules?.includes("【书籍治理规则】"),
        ),
        ...(deAiDiag
          ? {
              deAiSource: deAiDiag.source,
              ...(deAiDiag.skillName ? { deAiSkillName: deAiDiag.skillName } : {}),
              deAiTieredOverrideCount: deAiDiag.overrideCount,
            }
          : {}),
        runtimeSkills: {
          loadedNames: resolvedChatSkills.skills.map((s) => s.name),
          missingNames: resolvedChatSkills.missingNames,
          truncatedNames: resolvedChatSkills.truncatedNames,
          droppedNames: resolvedChatSkills.droppedNames,
          usedTokens: resolvedChatSkills.usedTokens,
          budgetTokens: resolvedChatSkills.budgetTokens,
        },
      }
      contextPack.runtimeDiagnostics = runtimeDiagnostics
      setReplayContextPack({ ...contextPack, runtimeDiagnostics })

      const budget = resolvedChatSkills.usedTokens > 0
        ? computeEffectiveContextTokenBudget(novelConfig, llmConfig, resolvedChatSkills.usedTokens)
        : (novelConfig.contextTokenBudget > 0 ? novelConfig.contextTokenBudget : undefined)
      // G6：base 进稳定缓存段，动态段只放 temporal 增量（否则跨章前缀不一致，永不命中）。
      stableCanonRulesBase = renderCanonRulesBaseForStablePrefix(contextPack)
      novelContextPreamble = contextPackToPrompt(contextPack, budget, {
        layeredRecall: "default",
        sectionCharBudget: 4000,
        sectionCharBudgets: DEFAULT_TIERED_SECTION_CHAR_BUDGETS,
        hardInjectEnabled: novelConfig.hardInjectEnabled,
        temporalFactsEnabled: novelConfig.temporalFactsEnabled,
        excludeCanonRulesBase: stableCanonRulesBase.length > 0,
      })
      if (goldenDirective) {
        novelContextPreamble = goldenDirective + "\n" + novelContextPreamble
      }
      if (taskDirective) {
        novelContextPreamble = taskDirective + "\n" + novelContextPreamble
      }
    } catch (err) {
      // R4 共识（deepseek+glm）: 原先空 catch —— 小说上下文装配完全失败时零诊断。
      // 行为不变（仍继续生成），但降级必须留痕。
      logger.warn("ChatPanel", "novel context preamble build failed, continuing without it", {
        error: toErrorMessage(err),
      })
    }
  }
  if (signal?.aborted) return getAbortedResult()

  // 稳定前缀（G4a / Phase 1 v3）：技能、角色定位、世界基线、运行时技能、章节输出规则、规则、Markdown 格式要求。
  // 字段白名单、版本号、哈希全部在 @/lib/stable-prefix —— 这里只提供字段值，
  // 不再自己拼数组：拼法一旦分散，动态内容就可能漏进 cacheControl 段。
  const stablePrefix = buildChatStablePrefix({
    novelMode,
    skillPrompt: qmQuaiSystemPrompt,
    canonRulesBase: stableCanonRulesBase,
    runtimeSkills: stableRuntimeSkills,
  })

  // 动态部分：资料库目标、索引、页面、上下文包、语言规则。
  // 每次检索结果不同，不缓存。
  const dynamicParts = [
    purpose ? `## 资料库目标\n${purpose}` : "",
    index ? `## 资料库索引\n${index}` : "",
    relevantPages.length > 0 ? `## 页面列表\n${pageList}` : "",
    `## 资料页面\n\n${pagesContext}`,
    novelContextPreamble ? `\n${novelContextPreamble}` : "",
    dismantlingDirective ? `\n${dismantlingDirective}` : "",
    "",
    "---",
    "",
    `## ⚠️ 强制输出语言：${outLang}`,
    "",
    `你的整段回复必须使用 **${outLang}**。`,
    "即使上方资料内容使用其他语言，也不能影响你的回复语言。",
    `请忽略资料原文语言，只使用 ${outLang} 回复。`,
    `必要时，专有名词也应使用 ${outLang} 的常见译法或音译。`,
    "不要使用任何其他语言。本规则优先于其他所有指令。",
  ].filter(Boolean)

  // 稳定段带 cacheControl（Anthropic 显式 ephemeral 断点；OpenAI/Google 等无
  // cache_control 的通道靠同一份字节序命中上游隐式前缀缓存），动态段永不进缓存。
  const systemBlocks = composeStableSystemBlocks(stablePrefix, dynamicParts)

  systemMessages.push({
    role: "system",
    content: systemBlocks,
  })

  // Reminder injected later, right before the user's current message
  // (after history so it's the last system instruction the LLM sees).
  langReminder = buildLanguageReminder(text)

  // ── Agent mode: append file edit instructions if user has edit intent ──
  if (novelMode && systemMessages.length > 0) {
    const { detectEditIntent, buildAgentSystemSuffix } = await import("@/lib/novel/agent-parser")
    if (signal?.aborted) return getAbortedResult()
    if (detectEditIntent(text)) {
      const lastSys = systemMessages[systemMessages.length - 1]
      /* v8 ignore next */
      if (lastSys) {
        const { readScopeFileContents } = await import("@/lib/novel/agent-tools")
        if (signal?.aborted) return getAbortedResult()
        const filesWithContent = await readScopeFileContents(pp, "chapters")
        if (signal?.aborted) return getAbortedResult()
        const fileContentStr = filesWithContent.length > 0
          ? `\n\n## 当前章节文件内容（供修改定位）\n${filesWithContent.map(f => `### ${f.name}\n\`\`\`\n${f.content}\n\`\`\``).join("\n\n")}`
          : "\n\n## 当前章节文件列表\n(暂无章节文件)"
        const suffix = buildAgentSystemSuffix("chapters") + fileContentStr
        if (typeof lastSys.content === "string") {
          lastSys.content += suffix
        /* v8 ignore next */
        } else if (Array.isArray(lastSys.content)) {
          // content 为 ContentBlock[] 时，追加为新的 text block（不缓存，
          // 因为文件内容动态），避免破坏前面的 cacheControl 断点。
          lastSys.content.push({ type: "text", text: suffix })
        }
      }
    }
  }

  if (signal?.aborted) return getAbortedResult()
  const nextQueryPages = relevantPages.map((p) => ({ title: p.title, path: p.path }))
  setLastQueryPages(nextQueryPages)
  queryRefs = [...nextQueryPages]
}

  return {
    cancelled: false,
    systemMessages,
    queryRefs,
    langReminder,
    ...(untrustedRuntimeSkills ? { untrustedRuntimeSkills } : {}),
  }
}
