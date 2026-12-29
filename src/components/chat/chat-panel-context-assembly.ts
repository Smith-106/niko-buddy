// SPDX-License-Identifier: GPL-3.0-only
import { buildGoldenThreeChapterDirective } from "@/lib/novel/canon"
import { buildQmQuaiSystemPrompt, resolveUnifiedDeAiRuntime } from "@/lib/novel/de-ai"
import { buildTaskDirective } from "@/lib/novel/pipeline"
import { DEFAULT_TIERED_SECTION_CHAR_BUDGETS, computeEffectiveContextTokenBudget, resolveRuntimeSkillsForStage } from "@/lib/novel/skills"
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
  buildLayeredChatStablePrefix,
  composeLayeredStableSystemBlocks,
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
const BOOK_RULES_HEADER_RE = /## 书籍治理规则|【书籍治理规则】/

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
  /* v8 ignore next -- defensive truncation marker when wiki index exceeds char budget */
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

type ContextEngineMod = typeof import("@/lib/novel/context")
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
    contextEngineMod = await import("@/lib/novel/context")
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
interface DeAiDiagInfo {
  source: "de-ai-skills-json" | "de-ai-skill-txt" | "scene-bundle" | "builtin"
  skillName?: string
  overrideCount: number
}

async function resolveDeAiPromptForChat(
  project: WikiProject | null,
  effectiveTaskRoute: TaskRouteResult | null,
  text: string,
  signal?: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; qmQuaiSystemPrompt: string; deAiDiag?: DeAiDiagInfo }> {
  const shouldUseQmQuaiSkill = effectiveTaskRoute != null && (
    effectiveTaskRoute.intent === "write_chapter" ||
    effectiveTaskRoute.intent === "continue_chapter" ||
    effectiveTaskRoute.intent === "rewrite_chapter"
  )
  if (!shouldUseQmQuaiSkill) return { aborted: false, qmQuaiSystemPrompt: "" }
  if (!project) return { aborted: false, qmQuaiSystemPrompt: buildQmQuaiSystemPrompt(), deAiDiag: { source: "builtin", overrideCount: 0 } }
  const unifiedDeAi = await resolveUnifiedDeAiRuntime({ projectPath: project.path, userRequest: text }).catch((err) => {
    logger.warn("ChatPanel", "resolveUnifiedDeAiRuntime failed, using builtin", { error: toErrorMessage(err) })
    ;(toast.warning ?? toast.info)(i18n.t("chat.deAiSkillLoadFailed", {
      defaultValue: "Custom de-AI skill failed to load; falling back to built-in rules.",
    }))
    return null
  })
  if (signal?.aborted) return { aborted: true }
  const qmQuaiSystemPrompt = buildQmQuaiSystemPrompt(unifiedDeAi?.skillPrompt ?? undefined)
  if (!unifiedDeAi) return { aborted: false, qmQuaiSystemPrompt }
  const ov = unifiedDeAi.tieredOverrides
  const overrideCount = ov ? Object.keys(ov.tierOverrides).length + ov.customEntries.length + ov.disabledTerms.length : 0
  return {
    aborted: false,
    qmQuaiSystemPrompt,
    deAiDiag: {
      source: unifiedDeAi.source,
      ...(unifiedDeAi.skillName ? { skillName: unifiedDeAi.skillName } : {}),
      overrideCount,
    },
  }
}

type RelevantPageEntry = { title: string; path: string; content: string; priority: number }

async function collectRelevantWikiPages(opts: {
  pp: string
  topSearchResults: Awaited<ReturnType<typeof searchWiki>>
  graph: Awaited<ReturnType<(typeof import("@/lib/graph-relevance"))["buildRetrievalGraph"]>>
  getRelatedNodes: (typeof import("@/lib/graph-relevance"))["getRelatedNodes"]
  pageBudget: number
  maxPageSize: number
  signal?: AbortSignal
}): Promise<{ aborted: true } | { aborted: false; relevantPages: RelevantPageEntry[] }> {
  const { pp, topSearchResults, graph, getRelatedNodes, pageBudget, maxPageSize, signal } = opts
  const expandedIds = new Set<string>()
  const searchHitPaths = new Set(topSearchResults.map((r) => r.path))
  const graphExpansions: { title: string; path: string; relevance: number }[] = []
  for (const result of topSearchResults) {
    const nodeId = getFileName(result.path).replace(/\.md$/, "")
    for (const { node, relevance } of getRelatedNodes(nodeId, graph, 3)) {
      if (relevance < 2.0 || searchHitPaths.has(node.path) || expandedIds.has(node.id)) continue
      expandedIds.add(node.id)
      graphExpansions.push({ title: node.title, path: node.path, relevance })
    }
  }
  graphExpansions.sort((a, b) => b.relevance - a.relevance)

  const orderedCandidates: CandidatePage[] = []
  const candidateSeen = new Set<string>()
  const pushCandidate = (title: string, path: string, priority: number) => {
    if (candidateSeen.has(path)) return
    candidateSeen.add(path)
    orderedCandidates.push({ title, path, priority })
  }
  for (const r of topSearchResults) if (r.titleMatch) pushCandidate(r.title, r.path, 0)
  for (const r of topSearchResults) if (!r.titleMatch) pushCandidate(r.title, r.path, 1)
  for (const exp of graphExpansions) pushCandidate(exp.title, exp.path, 2)

  const prefetchedPages = await prefetchCandidatePages(orderedCandidates, signal)
  if (signal?.aborted) return { aborted: true }

  let usedChars = 0
  const relevantPages: RelevantPageEntry[] = []
  const tryCommitRawPage = (title: string, filePath: string, priority: number, raw: string | null): boolean => {
    if (raw === null || usedChars >= pageBudget) return false
    const relativePath = getRelativePath(filePath, pp)
    const truncated = raw.length > maxPageSize ? raw.slice(0, maxPageSize) + "\n\n[...truncated...]" : raw
    if (usedChars + truncated.length > pageBudget) return false
    usedChars += truncated.length
    relevantPages.push({ title, path: relativePath, content: truncated, priority })
    return true
  }
  for (const candidate of orderedCandidates) {
    if (usedChars >= pageBudget) break
    tryCommitRawPage(candidate.title, candidate.path, candidate.priority, prefetchedPages.get(candidate.path) ?? null)
  }
  if (relevantPages.length === 0) {
    if (signal?.aborted) return { aborted: true }
    const overviewPath = `${pp}/wiki/overview.md`
    try {
      const overviewRaw = await readFile(overviewPath)
      if (signal?.aborted) return { aborted: true }
      tryCommitRawPage("Overview", overviewPath, 3, overviewRaw)
    } catch (err) {
      logger.warn("ChatPanel", "read wiki page failed during context assembly", { filePath: overviewPath, error: toErrorMessage(err) })
    }
  }
  if (signal?.aborted) return { aborted: true }
  return { aborted: false, relevantPages }
}

function buildChatRuntimeDiagnostics(
  novelConfig: ReturnType<typeof useWikiStore.getState>["novelConfig"],
  contextPack: { canonRulesBase?: string; canonRules?: string },
  deAiDiag: DeAiDiagInfo | undefined,
  resolvedChatSkills: Awaited<ReturnType<typeof resolveRuntimeSkillsForStage>>,
) {
  return {
    ...(novelConfig.activeCraftPresetId ? { activeCraftPresetId: novelConfig.activeCraftPresetId } : {}),
    bookRulesActive: Boolean(
      BOOK_RULES_HEADER_RE.test(contextPack.canonRulesBase ?? "") ||
      BOOK_RULES_HEADER_RE.test(contextPack.canonRules ?? ""),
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
}

async function resolveNovelContextPreambleForChat(opts: {
  pp: string
  text: string
  effectiveTaskRoute: TaskRouteResult
  goldenThreeChapter: GoldenThreeChapterRequest | undefined
  novelConfig: ReturnType<typeof useWikiStore.getState>["novelConfig"]
  llmConfig: LlmConfig
  contextPackPromise: Promise<PrefetchedContextPackOutcome>
  deAiDiag?: DeAiDiagInfo
  signal?: AbortSignal
  requestSoulDialog: AssembleChatContextParams["requestSoulDialog"]
  setReplayContextPack: AssembleChatContextParams["setReplayContextPack"]
}): Promise<
  | { cancelled: true; message: string }
  | { cancelled: false; novelContextPreamble: string; stableCanonRulesBase: string; stableRuntimeSkills: string; untrustedRuntimeSkills: string }
> {
  const { pp, text, effectiveTaskRoute, goldenThreeChapter, novelConfig, llmConfig, contextPackPromise, deAiDiag, signal, requestSoulDialog, setReplayContextPack } = opts
  let novelContextPreamble = ""
  let stableCanonRulesBase = ""
  let stableRuntimeSkills = ""
  let untrustedRuntimeSkills = ""
  try {
    const taskDirective = buildTaskDirective(effectiveTaskRoute)
    const goldenDirective = buildGoldenThreeChapterDirective(goldenThreeChapter)
    const outcome = await contextPackPromise
    if (signal?.aborted) return { cancelled: true, message: i18n.t("chat.generationStopped") }
    if (!outcome.ok && outcome.stage === "import") throw outcome.error
    const contextEngineMod = outcome.contextEngineMod!
    const { contextPackToPrompt, renderCanonRulesBaseForStablePrefix } = contextEngineMod
    const contextPack = outcome.ok
      ? outcome.pack
      : (() => {
          logger.warn("ChatPanel", "buildContextPack failed, degrading to empty pack", { error: toErrorMessage(outcome.error) })
          toast.info(i18n.t("chat.contextPackDegraded"))
          return buildDegradedContextPack(contextEngineMod, text)
        })()
    if (signal?.aborted) return { cancelled: true, message: i18n.t("chat.generationStopped") }
    setReplayContextPack(contextPack)
    if (contextPack.characterAuras.trim()) {
      const confirmed = await requestSoulDialog(contextPack.characterAuras)
      if (signal?.aborted) return { cancelled: true, message: i18n.t("chat.generationStopped") }
      if (!confirmed) return { cancelled: true, message: i18n.t("chat.soulContextCancelled") }
    }
    const resolvedChatSkills = await resolveRuntimeSkillsForStage({
      projectPath: pp, stage: "chat", novelConfig, taskIntent: effectiveTaskRoute.intent,
      requestText: text, windowTokens: llmConfig.maxContextSize, pack: contextPack,
    })
    if (signal?.aborted) return { cancelled: true, message: i18n.t("chat.generationStopped") }
    const { trustedSystemSkills, untrustedUserSkills } = partitionResolvedRuntimeSkills(resolvedChatSkills)
    stableRuntimeSkills = untrustedUserSkills
      ? [trustedSystemSkills, RUNTIME_SKILL_UNTRUSTED_SYSTEM_NOTICE].filter(Boolean).join("\n\n")
      : trustedSystemSkills
    untrustedRuntimeSkills = untrustedUserSkills
    const runtimeDiagnostics = buildChatRuntimeDiagnostics(novelConfig, contextPack, deAiDiag, resolvedChatSkills)
    contextPack.runtimeDiagnostics = runtimeDiagnostics
    setReplayContextPack({ ...contextPack, runtimeDiagnostics })
    const budget = resolvedChatSkills.usedTokens > 0
      ? computeEffectiveContextTokenBudget(novelConfig, llmConfig, resolvedChatSkills.usedTokens)
      : (novelConfig.contextTokenBudget > 0 ? novelConfig.contextTokenBudget : undefined)
    stableCanonRulesBase = renderCanonRulesBaseForStablePrefix(contextPack)
    novelContextPreamble = contextPackToPrompt(contextPack, budget, {
      layeredRecall: "default", sectionCharBudget: 4000, sectionCharBudgets: DEFAULT_TIERED_SECTION_CHAR_BUDGETS,
      hardInjectEnabled: novelConfig.hardInjectEnabled ?? novelConfig.retrieval?.hardInjectEnabled,
      temporalFactsEnabled: novelConfig.temporalFactsEnabled ?? novelConfig.retrieval?.temporalFactsEnabled,
      excludeCanonRulesBase: stableCanonRulesBase.length > 0,
    })
    if (goldenDirective) novelContextPreamble = goldenDirective + "\n" + novelContextPreamble
    if (taskDirective) novelContextPreamble = taskDirective + "\n" + novelContextPreamble
  } catch (err) {
    // #140.3: 规范/技能上下文加载失败时显式告警，避免静默吞错导致“裸奔写作”
    const errMsg = toErrorMessage(err)
    logger.warn("ChatPanel", "novel context preamble build failed, continuing without it", { error: errMsg })
    ;(toast.warning ?? toast.info)(i18n.t("chat.rulesOrSkillsLoadFailed", {
      error: errMsg,
      defaultValue: `Writing rules/skills context failed to load (${errMsg}); continuing with reduced context.`,
    }))
  }
  return { cancelled: false, novelContextPreamble, stableCanonRulesBase, stableRuntimeSkills, untrustedRuntimeSkills }
}

function extractExplicitEditTargetChapters(
  text: string,
  routeChapterNumber?: number,
): number[] {
  const found = new Set<number>()
  if (typeof routeChapterNumber === "number" && Number.isSafeInteger(routeChapterNumber) && routeChapterNumber > 0) {
    found.add(routeChapterNumber)
  }
  const zhMatches = text.matchAll(/第\s*(\d{1,5})\s*章/g)
  for (const m of zhMatches) {
    const n = Number.parseInt(m[1]!, 10)
    if (Number.isSafeInteger(n) && n > 0) found.add(n)
  }
  const enMatches = text.matchAll(/\b(?:chapter|ch)[-_\s]?0*(\d{1,5})\b/gi)
  for (const m of enMatches) {
    const n = Number.parseInt(m[1]!, 10)
    if (Number.isSafeInteger(n) && n > 0) found.add(n)
  }
  return [...found].sort((a, b) => a - b)
}

const EDIT_INTENT_MAX_CHAPTER_FILES = 3
const EDIT_INTENT_MAX_TOTAL_CHARS = 16_000

async function appendEditIntentAgentSuffixIfNeeded(
  pp: string,
  text: string,
  systemMessages: LLMMessage[],
  signal?: AbortSignal,
  routeChapterNumber?: number,
): Promise<boolean> {
  if (systemMessages.length === 0) return false
  const { detectEditIntent, buildAgentSystemSuffix } = await import("@/lib/novel/agent")
  if (signal?.aborted) return true
  if (!detectEditIntent(text)) return false
  const lastSys = systemMessages[systemMessages.length - 1]!
  const { readScopeFileContents } = await import("@/lib/novel/agent")
  if (signal?.aborted) return true
  // #204.2：禁止盲注前 20 章全文；仅按用户显式指定章号或当前打开的章节文件在预算上限内注入片段
  const targetChapterNumbers = extractExplicitEditTargetChapters(text, routeChapterNumber)
  const selectedFile = useWikiStore.getState().selectedFile ?? null
  const filesWithContent = await readScopeFileContents(pp, "chapters", EDIT_INTENT_MAX_CHAPTER_FILES, {
    targetChapterNumbers,
    selectedFile,
    maxTotalChars: EDIT_INTENT_MAX_TOTAL_CHARS,
    requireExplicitTarget: true,
  })
  if (signal?.aborted) return true
  const fileContentStr = filesWithContent.length > 0
    ? `\n\n${i18n.t("components.chat.contextAssembly.currentChapterContentsHeading")}\n${filesWithContent.map((f) => `### ${f.name}\n\`\`\`\n${f.content}\n\`\`\``).join("\n\n")}`
    : `\n\n${i18n.t("components.chat.contextAssembly.emptyChapterList")}`
  const suffix = buildAgentSystemSuffix("chapters") + fileContentStr
  if (typeof lastSys.content === "string") {
    lastSys.content += suffix
  /* v8 ignore next -- defensive branch: multimodal content-part array system prompt */
  } else if (Array.isArray(lastSys.content)) {
    lastSys.content.push({ type: "text", text: suffix })
  }
  return false
}

export async function assembleChatContext(
  params: AssembleChatContextParams,
): Promise<AssembleChatContextResult> {
  const {
    text, project, novelMode, effectiveTaskRoute, goldenThreeChapter,
    dismantlingDirective, llmConfig, signal, requestSoulDialog, setReplayContextPack,
  } = params
  if (signal?.aborted) return getAbortedResult()

  const systemMessages: LLMMessage[] = []
  let queryRefs: { title: string; path: string }[] = []
  let langReminder: string | undefined
  let untrustedRuntimeSkills = ""

  const deAiRes = await resolveDeAiPromptForChat(project, effectiveTaskRoute, text, signal)
  if (deAiRes.aborted) return getAbortedResult()
  const { qmQuaiSystemPrompt, deAiDiag } = deAiRes

  if (project && isGreeting(text)) {
    const outLang = getOutputLanguage(text)
    systemMessages.push({
      role: "system",
      content: [
        i18n.t("components.chat.contextAssembly.greetingRole", { projectName: project.name }),
        i18n.t("components.chat.contextAssembly.greetingShortReply"),
        i18n.t("components.chat.contextAssembly.greetingNoFabrication"),
        "",
        i18n.t("components.chat.contextAssembly.replyInLanguage", { language: outLang }),
      ].join("\n"),
    })
  } else if (project) {
    const pp = normalizePath(project.path)
    const dataVersion = useWikiStore.getState().dataVersion
    const { indexBudget: INDEX_BUDGET, pageBudget: PAGE_BUDGET, maxPageSize: MAX_PAGE_SIZE } =
      computeContextBudget(llmConfig.maxContextSize)
    const shouldLoadNovelContext = Boolean(novelMode && project && effectiveTaskRoute)
    const novelConfigForPack = shouldLoadNovelContext ? useWikiStore.getState().novelConfig : undefined
    const contextPackPromise = shouldLoadNovelContext && novelConfigForPack
      ? startNovelContextPackLoad(pp, text, effectiveTaskRoute!.chapterNumber, novelConfigForPack, llmConfig)
      : null

    const [rawIndex, purpose, searchResults, graphResult] = await Promise.all([
      readFile(`${pp}/wiki/index.md`).catch((err) => { logger.warn("ChatPanel", "read wiki index.md failed, continuing without index", { error: toErrorMessage(err) }); return "" }),
      readFile(`${pp}/purpose.md`).catch((err) => { logger.warn("ChatPanel", "read purpose.md failed, continuing without purpose", { error: toErrorMessage(err) }); return "" }),
      searchWiki(pp, text, { rerank: true, topK: 10, rerankPurpose: i18n.t("components.chat.contextAssembly.rerankPurpose") }),
      import("@/lib/graph-relevance").then(async ({ buildRetrievalGraph, getRelatedNodes }) => ({
        graph: await buildRetrievalGraph(pp, dataVersion),
        getRelatedNodes,
      })),
    ])
    if (signal?.aborted) return getAbortedResult()

    const index = trimIndexByRelevance(rawIndex, text, INDEX_BUDGET)
    const pagesOutcome = await collectRelevantWikiPages({
      pp, topSearchResults: searchResults.slice(0, 10), graph: graphResult.graph,
      getRelatedNodes: graphResult.getRelatedNodes, pageBudget: PAGE_BUDGET, maxPageSize: MAX_PAGE_SIZE, signal,
    })
    if (pagesOutcome.aborted) return getAbortedResult()
    const { relevantPages } = pagesOutcome

    const pagesContext = relevantPages.length > 0
      ? relevantPages.map((p, i) => `### [${i + 1}] ${p.title}\nPath: ${p.path}\n\n${p.content}`).join("\n\n---\n\n")
      : "(No wiki pages found)"
    const pageList = relevantPages.map((p, i) => `[${i + 1}] ${p.title} (${p.path})`).join("\n")
    const outLang = getOutputLanguage(text)

    let novelContextPreamble = ""
    let stableCanonRulesBase = ""
    let stableRuntimeSkills = ""
    if (shouldLoadNovelContext && contextPackPromise && novelConfigForPack && effectiveTaskRoute) {
      const novelRes = await resolveNovelContextPreambleForChat({
        pp, text, effectiveTaskRoute, goldenThreeChapter, novelConfig: novelConfigForPack, llmConfig,
        contextPackPromise, deAiDiag, signal, requestSoulDialog, setReplayContextPack,
      })
      if (novelRes.cancelled) return { cancelled: true, message: novelRes.message }
      novelContextPreamble = novelRes.novelContextPreamble
      stableCanonRulesBase = novelRes.stableCanonRulesBase
      stableRuntimeSkills = novelRes.stableRuntimeSkills
      untrustedRuntimeSkills = novelRes.untrustedRuntimeSkills
    }
    if (signal?.aborted) return getAbortedResult()

    const { base: stableBasePrefix, intent: stableIntentPrefix } = buildLayeredChatStablePrefix({
      novelMode, skillPrompt: qmQuaiSystemPrompt, canonRulesBase: stableCanonRulesBase, runtimeSkills: stableRuntimeSkills,
    })
    const dynamicParts = [
      purpose ? `${i18n.t("components.chat.contextAssembly.wikiPurposeHeading")}\n${purpose}` : "",
      index ? `${i18n.t("components.chat.contextAssembly.wikiIndexHeading")}\n${index}` : "",
      relevantPages.length > 0 ? `${i18n.t("components.chat.contextAssembly.pageListHeading")}\n${pageList}` : "",
      `${i18n.t("components.chat.contextAssembly.wikiPagesHeading")}\n\n${pagesContext}`,
      novelContextPreamble ? `\n${novelContextPreamble}` : "",
      dismantlingDirective ? `\n${dismantlingDirective}` : "",
      "", "---", "",
      i18n.t("components.chat.contextAssembly.forceOutputLangHeading", { language: outLang }), "",
      i18n.t("components.chat.contextAssembly.forceOutputLangBody", { language: outLang }),
      i18n.t("components.chat.contextAssembly.forceOutputLangIgnoreSource"),
      i18n.t("components.chat.contextAssembly.forceOutputLangOnly", { language: outLang }),
      i18n.t("components.chat.contextAssembly.forceOutputLangProperNouns", { language: outLang }),
      i18n.t("components.chat.contextAssembly.forceOutputLangPriority"),
    ].filter(Boolean)

    systemMessages.push({
      role: "system",
      content: composeLayeredStableSystemBlocks(stableBasePrefix, stableIntentPrefix, dynamicParts),
    })
    langReminder = buildLanguageReminder(text)

    if (novelMode && await appendEditIntentAgentSuffixIfNeeded(pp, text, systemMessages, signal, effectiveTaskRoute?.chapterNumber)) {
      return getAbortedResult()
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
