/**
 * Wave 4 (v2.5.0): 批量去AI味 — 调度编排。
 *
 * 流程：章节枚举 → 状态装载（恢复 or 新建）→ worker-pool 逐章
 * （机械双遍 → LLM 改写 → 草稿工件）→ 进度回调 → 摘要。
 * accept-all / 逐章 accept 回填前以当前磁盘内容对生成时快照做变更守卫
 * （不一致 → skip + 冲突提示），再经 writeFileAtomic 原子写回
 * （保留 frontmatter + 标题，仅替换正文）。
 */

import { listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { makeRequestCancelledError } from "@/lib/llm-client"
import { streamChatManaged } from "@/lib/llm-stream"
import type { ChatMessage } from "@/lib/llm-providers"
import {
  arePathsEqual,
  hasUnsafeEncodedPathTokens,
  isFilesystemRootPath,
  isPathInside,
  normalizeLexicalPath,
  normalizePath,
} from "@/lib/path-utils"
import { replaceWholeChapterBody, replaceWholeChapterBodyIfUnchanged } from "@/lib/chapter-selection"
import { syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"
import {
  buildUserAwareDeAiPrompt,
  getAvoidWords,
  hasUserDeAiWeights,
  loadUserMemoryForProject,
} from "@/lib/user-memory"
import {
  extractChapterNumber,
  findChapterFileByNumber,
  flattenMdFiles,
  invalidateChapterCache,
} from "../chapter/chapter-utils"
import { withProjectLock } from "../novel-locks"
import {
  buildDeAiRewriteMessages,
  BUILTIN_DE_AI_SKILL_VERSION,
  extractDeAiChapterBody,
  resolveUnifiedDeAiRuntime,
} from "../de-ai/de-ai-adapter"
import { runDeAiDualPass, formatDualPassPromptFragment } from "../de-ai/de-ai-dual-pass"
import { classifyIntervention } from "../de-ai/de-ai-intensity"
import { lockProtectedSpans, buildPreserveDirective } from "../de-ai/de-ai-preserve-lock"
import { runDeAiSelfCheck } from "../de-ai/de-ai-selfcheck"
import { overCorrectionReport, slopScore } from "../de-ai/mechanical-slop-detector"
import {
  echoReportToText,
  chapterStructuralSignature,
  signaturesSimilar,
  type StructuralSignature,
} from "../planning/narrative-echo-detector"
import { loadNovelProjectMeta } from "../project-meta"
import {
  appendRecoveryDirectives,
  checkPer1kRecovery,
  measurePer1kProfile,
} from "../character/voiceprint-target-profile"
import { isTransientLlmError, runBatch, runWithBackoff } from "./concurrency"
import { deleteDeAiBatchDraft, loadDeAiBatchDraftDetailed, saveDeAiBatchDraft } from "./drafts"
import {
  DeAiBatchUnacceptedDraftsError,
  createDeAiBatchState,
  createDeAiChapterStatePersister,
  deriveRemainingQueue,
  loadDeAiBatchState,
  persistInitialDeAiBatchState,
  resumeDeAiBatchState,
  sanitizeDeAiBatchState,
  updateDeAiBatchState,
} from "./resume"
export { DeAiBatchUnacceptedDraftsError, createDeAiChapterStatePersister }
import {
  DE_AI_BATCH_SCHEMA,
  clampDeAiBatchConcurrency,
  isValidDeAiBatchChapterNumber,
  normalizeDeAiBatchQueue,
  type ChapterFailure,
  type DeAiBatchDraftArtifact,
  type DeAiBatchOptions,
  type DeAiBatchProgress,
  type DeAiBatchState,
  type DeAiBatchSummary,
  type DeAiChapterState,
} from "./types"
import { logger, toErrorMessage } from "@/lib/utils"

function nowIso(): string {
  return new Date().toISOString()
}

function generateDeAiBatchId(): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `de-ai-${Date.now().toString(36)}-${rand}`
}

function isAbortError(error: unknown): boolean {
  const message = toErrorMessage(error)
  return /abort|request cancelled|request canceled/i.test(message)
}

/** 廉价子串扫描：用户避用词命中 (Wave 4 additive; 小词表, 批量可控)。 */
function scanAvoidWords(
  text: string,
  avoidWords: readonly string[],
): Array<{ word: string; count: number }> {
  const hits: Array<{ word: string; count: number }> = []
  for (const word of avoidWords) {
    const trimmed = word.trim()
    if (!trimmed) continue
    let count = 0
    let index = text.indexOf(trimmed)
    while (index !== -1) {
      count += 1
      index = text.indexOf(trimmed, index + trimmed.length)
    }
    if (count > 0) hits.push({ word: trimmed, count })
  }
  return hits
}

async function resolveGenre(projectPath: string): Promise<string | undefined> {
  const meta = await loadNovelProjectMeta(projectPath)
  return meta?.genre?.trim() || undefined
}

const CHAPTER_DIR_CANDIDATES = ["QM/chapters", "wiki/chapters"] as const

function resolveChapterDirs(projectPath: string): string[] {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  return CHAPTER_DIR_CANDIDATES.map((rel) => `${root}/${rel}`)
}

async function listChapterFilesFromDir(dirPath: string): Promise<Array<{ name: string; path: string }>> {
  try {
    const tree = await listDirectory(dirPath)
    if (!Array.isArray(tree)) return []
    const flattened = flattenMdFiles(tree)
    return Array.isArray(flattened) ? flattened : []
  } catch (err) {
    logger.warn("de-ai-batch", "listDirectory failed for chapter directory candidate", {
      dirPath,
      error: toErrorMessage(err),
    })
    return []
  }
}

async function listAllChapterNumbers(projectPath: string): Promise<number[]> {
  const seenNumbers = new Set<number>()
  for (const dirPath of resolveChapterDirs(projectPath)) {
    const files = await listChapterFilesFromDir(dirPath)
    for (const file of files) {
      const num = extractChapterNumber(file.name.replace(/\.md$/i, ""))
      if (num !== null) seenNumbers.add(num)
    }
  }
  return [...seenNumbers].sort((a, b) => a - b)
}

async function findUnifiedChapterFileByNumber(
  projectPath: string,
  chapterNumber: number,
): Promise<string | null> {
  const qmDir = resolveChapterDirs(projectPath)[0]!
  const qmFiles = await listChapterFilesFromDir(qmDir)
  const qmPrefix = `${normalizePath(qmDir).replace(/\/+$/, "")}/`
  for (const file of qmFiles) {
    const normFilePath = normalizePath(file.path)
    if (!normFilePath.startsWith(qmPrefix)) continue
    const num = extractChapterNumber(file.name.replace(/\.md$/i, ""))
    if (num === chapterNumber) return file.path
  }
  return findChapterFileByNumber(projectPath, chapterNumber)
}

function reattachDeAiChapterHeader(
  originalContent: string,
  extractedBody: string,
  polishedBody: string,
): string {
  const trimmedOriginalBody = extractedBody.replace(/^(?:\r?\n)+/, "")
  const cleanedPolishedBody = extractDeAiChapterBody(polishedBody).replace(/^(?:\r?\n)+/, "")
  if (trimmedOriginalBody && originalContent.endsWith(trimmedOriginalBody)) {
    const originalHeader = originalContent.slice(0, originalContent.length - trimmedOriginalBody.length)
    return `${originalHeader}${cleanedPolishedBody}`
  }
  return replaceWholeChapterBody(originalContent, cleanedPolishedBody)
}

/** streamChat 错误走 onError 回调后 resolve（不 reject）→ 包装为 reject。 */
async function streamChatToText(
  config: DeAiBatchOptions["llmConfig"],
  messages: ChatMessage[],
  signal?: AbortSignal,
): Promise<string> {
  let result = ""
  let failure: Error | null = null
  await streamChatManaged(
    config,
    messages,
    {
      onToken: (token) => {
        result += token
      },
      onDone: () => {},
      onError: (error) => {
        failure = error
      },
    },
    signal,
    undefined,
    { source: "DeAiBatchScheduler" },
  )
  if (failure) throw failure
  // LL-2: transport 在用户中止时可能仍以 onDone 收尾（HTTP/CLI 两路均见）。
  // await 后以调用方 signal（真源标志位）为准，把取消抛成可识别错误，
  // 使 worker 既有 isAbortError → pending 分支对 HTTP 路径生效。
  if (signal?.aborted) throw makeRequestCancelledError()
  return result
}

function countByStatus(state: DeAiBatchState, status: DeAiChapterState["status"]): number {
  let count = 0
  for (const chapter of Object.values(state.perChapter)) {
    if (chapter.status === status) count += 1
  }
  return count
}

function countSettled(state: DeAiBatchState): number {
  return countByStatus(state, "ready")
    + countByStatus(state, "failed")
    + countByStatus(state, "skipped")
    + countByStatus(state, "accepted")
    + countByStatus(state, "rejected")
}

interface DeAiBatchRunSetup {
  concurrency: number
  userPrompt: string | undefined
  avoidWords: readonly string[] | undefined
  customSkill: string | undefined
  tieredTable: NonNullable<Awaited<ReturnType<typeof resolveUnifiedDeAiRuntime>>>["tieredTable"] | undefined
  chapterNumbers: number[]
  state: DeAiBatchState
  canResume: boolean
  initialPhase: DeAiBatchState["phase"] | null
  initialBatchId: string | null
  forceFresh: boolean
}

interface DeAiBatchWorkerContext {
  projectPath: string
  options: DeAiBatchOptions
  state: DeAiBatchState
  userPrompt: string | undefined
  avoidWords: readonly string[] | undefined
  customSkill: string | undefined
  tieredTable: DeAiBatchRunSetup["tieredTable"]
  recordEchoSignature: (chapterNumber: number, signature: StructuralSignature) => void
  flushPersist: () => Promise<void>
  emitProgress: (patch: Partial<DeAiBatchProgress>) => void
  updateChapter: (chapterNumber: number, patch: Partial<DeAiChapterState>) => void
}

/**
 * P1-4 跨章回纹 (36 号接线, Track B soft): 窗口内前序已处理章节的回显命中。
 * 并发 worker 下以 state.echoSignatures (持久化) 为真源, 按章节号取最近 windowSize 个
 * 前序签名做同构判定 —— 断点恢复天然一致 (resume 后签名随 state 保留)。
 */
function detectChapterEchoMatches(
  state: DeAiBatchState,
  chapterNumber: number,
  signature: StructuralSignature,
): number[] {
  const prior = Object.entries(state.echoSignatures ?? {})
    .map(([n, sig]) => ({ chapter: Number(n), sig }))
    .filter((e) => e.chapter < chapterNumber)
    .sort((a, b) => b.chapter - a.chapter)
    .slice(0, 5)
  return prior
    .filter((e) => signaturesSimilar(e.sig, signature))
    .map((e) => e.chapter)
}

async function prepareDeAiBatchRun(
  projectPath: string,
  options: DeAiBatchOptions,
): Promise<DeAiBatchRunSetup> {
  const concurrency = clampDeAiBatchConcurrency(options.concurrency)
  const forceFresh = options.forceFresh === true
  const rawChapters = options.chapterNumbers ?? (await listAllChapterNumbers(projectPath))
  const chapterNumbers = normalizeDeAiBatchQueue(rawChapters)
  if (chapterNumbers.length === 0) {
    throw new Error("未找到可处理的章节（QM/chapters 与 wiki/chapters 均为空）")
  }

  // 状态：显式子集或 forceFresh → 新批次；否则读取已有批次供断点恢复
  const existing = options.chapterNumbers || forceFresh ? null : await loadDeAiBatchState(projectPath)
  const canResume =
    existing !== null
    && existing.schemaVersion === DE_AI_BATCH_SCHEMA
    && existing.phase !== "completed"
    && existing.phase !== "idle"

  const genre = options.genre ?? (await resolveGenre(projectPath))
  const userMemory = await loadUserMemoryForProject(projectPath)
  const userPrompt = options.userPrompt
    ?? (hasUserDeAiWeights(userMemory) ? buildUserAwareDeAiPrompt(userMemory, genre) : undefined)
  const avoidWords = options.avoidWords ?? getAvoidWords(userMemory)
  const unifiedDeAi = typeof resolveUnifiedDeAiRuntime === "function"
    ? await resolveUnifiedDeAiRuntime({
        projectPath,
        userRequest: "批量去AI味润色",
      }).catch((err) => { logger.warn("de-ai-batch", "resolveUnifiedDeAiRuntime failed, fallback null", { projectPath, error: toErrorMessage(err) }); return null })
    : null
  const customSkill = options.customSkill ?? unifiedDeAi?.skillPrompt ?? undefined
  const tieredTable = unifiedDeAi?.tieredTable

  const state = canResume
    ? resumeDeAiBatchState({ ...existing, concurrency })
    : createDeAiBatchState({
        batchId: generateDeAiBatchId(),
        queue: chapterNumbers,
        concurrency,
        genre,
      })

  return {
    concurrency,
    userPrompt,
    avoidWords,
    customSkill,
    tieredTable,
    chapterNumbers,
    state,
    canResume,
    initialPhase: existing?.phase ?? null,
    initialBatchId: existing?.batchId ?? null,
    forceFresh,
  }
}

async function rewriteAndPersistDeAiChapterDraft(
  ctx: DeAiBatchWorkerContext,
  chapterNumber: number,
  filePath: string,
  content: string,
  chapterBody: string,
  report: ReturnType<typeof runDeAiDualPass>,
  avoidWordsHits: Array<{ word: string; count: number }>,
  echoSignature: StructuralSignature,
): Promise<void> {
  const { projectPath, options, state, userPrompt, customSkill } = ctx
  const cleanBody = chapterBody.replace(/^(?:\r?\n)+/, "")
  // P1-2 preserve-lock: 仅对剥离 frontmatter + H1 标题后的纯正文加锁，避免锁住 YAML/标题元数据
  const lock = lockProtectedSpans(cleanBody)
  // 介入分级 (P0-2): light/medium/rewrite + cavitySkip 防过度改写。
  // 36 号: slopPenalty 直传机械层 slopScore (弃 highCount 代理);
  //        weightedScore 按 charCount 归一为每千字密度口径 (intensity 双轨)。
  const cavityBefore = overCorrectionReport(cleanBody)
  const slop = slopScore(cleanBody)
  const triage = classifyIntervention({
    slopPenalty: slop.slopPenalty,
    weightedScore: report.pass1.weightedScore,
    humanizerCavityScore: cavityBefore.humanizerCavityScore,
    sentenceLengthCV: cavityBefore.sentenceLengthCV,
    charCount: cleanBody.replace(/\s+/g, "").length,
  })

  // 53 号报告 P1-1: 改写前作者声纹画像 (targetProfile 未配置时零开销)
  const voiceprintBefore = options.targetProfile ? measurePer1kProfile(cleanBody) : []

  // P1-4 跨章回纹 (36 号接线, Track B soft): 查窗口回显, 注入改写提示
  const echoMatches = detectChapterEchoMatches(state, chapterNumber, echoSignature)
  const echoNote = echoReportToText(echoMatches, chapterNumber)

  const messages = buildDeAiRewriteMessages(lock.maskedText, customSkill, {
    userPrompt,
    dualPassFragment: appendRecoveryDirectives(
      formatDualPassPromptFragment(report, avoidWordsHits) + (echoNote ? `\n${echoNote}` : ""),
      cleanBody,
      options.targetProfile,
    ),
    cavityGuard: true,
    preserveDirective: buildPreserveDirective(lock.spans),
  })
  const candidate = await runWithBackoff(
    () => streamChatToText(options.llmConfig, messages, options.signal),
    { shouldRetry: (error) => !isAbortError(error) && isTransientLlmError(error) },
  )

  // LL-2: 空/纯空白候选（截断或思考未产出正文）拒绝落入 ready 草稿。
  if (!candidate.trim()) {
    throw new Error("模型返回空内容，已拒绝落 ready 草稿")
  }

  // P1-2 还原占位符 + 剥离模型误产出的头信息 + 逐字回拼原始 frontmatter/H1 标题
  const restoredRaw = lock.restore(candidate)
  const restoredBody = extractDeAiChapterBody(restoredRaw).replace(/^(?:\r?\n)+/, "")
  if (!restoredBody.trim()) {
    throw new Error("模型返回空内容，已拒绝落 ready 草稿")
  }
  const restoreCheck = lock.verify(restoredBody)
  const selfcheck = runDeAiSelfCheck(cleanBody, restoredBody)
  const cavityAfter = overCorrectionReport(restoredBody)
  const reattachedCandidate = reattachDeAiChapterHeader(content, chapterBody, restoredBody)

  // 53 号报告 P1-1: 改写后复测欠靶恢复方向 (纯函数, 记录 recoveryDeltas /
  // recoveryStalled 供审计; 不进门控, 守 Draft-first — 恢复是生成层语义)
  const recoveryDeltas = options.targetProfile
    ? checkPer1kRecovery(voiceprintBefore, measurePer1kProfile(restoredBody), options.targetProfile)
    : undefined

  const artifact: DeAiBatchDraftArtifact = {
    schemaVersion: DE_AI_BATCH_SCHEMA,
    batchId: state.batchId,
    chapterNumber,
    sourcePath: filePath,
    originalContent: content,
    candidateContent: reattachedCandidate,
    dualPassScore: report.pass1.weightedScore,
    avoidWordsHits,
    skillVersion: BUILTIN_DE_AI_SKILL_VERSION,
    interventionTier: triage.tier,
    echoChapters: echoMatches.length > 0 ? echoMatches : undefined,
    recoveryDeltas: recoveryDeltas?.map((d) => ({
      metric: d.metric,
      recovered: d.recovered,
      beforePerK: d.beforePerK,
      afterPerK: d.afterPerK,
    })),
    createdAt: nowIso(),
    updatedAt: nowIso(),
  }
  const draftPath = await saveDeAiBatchDraft(projectPath, artifact)
  ctx.updateChapter(chapterNumber, {
    status: "ready",
    draftPath,
    dualPassScore: report.pass1.weightedScore,
    selfCheckSummary: `${selfcheck.summary} | cavityAfter=${cavityAfter.humanizerCavityScore.toFixed(2)}`,
    preserveMissing: restoreCheck.missing,
    updatedAt: nowIso(),
  })
  ctx.emitProgress({
    processed: countByStatus(state, "ready")
      + countByStatus(state, "accepted")
      + countByStatus(state, "rejected"),
    done: countSettled(state),
    current: null,
  })
}

async function processDeAiBatchChapter(
  ctx: DeAiBatchWorkerContext,
  chapterNumber: number,
): Promise<void> {
  const { projectPath, options, state, avoidWords, tieredTable } = ctx
  const attempts = (state.perChapter[chapterNumber]?.attempts ?? 0) + 1
  ctx.updateChapter(chapterNumber, { status: "running", attempts, updatedAt: nowIso() })
  ctx.emitProgress({ current: { chapterNumber, status: "running" } })
  try {
    const filePath = await findUnifiedChapterFileByNumber(projectPath, chapterNumber)
    if (!filePath) throw new Error("章节文件不存在")
    const content = await readFile(filePath)
    if (!content.trim()) throw new Error("章节内容为空")
    const chapterBody = extractDeAiChapterBody(content)
    if (!chapterBody.trim()) throw new Error("章节内容为空")

    const report = tieredTable
      ? runDeAiDualPass(chapterBody, { tieredTable })
      : runDeAiDualPass(chapterBody)
    const avoidWordsHits = scanAvoidWords(chapterBody, avoidWords ?? [])
    const mechanicallyClean = report.pass1.hits.length === 0 && avoidWordsHits.length === 0
    // 跨章回纹签名在跳过章上也注册（保持窗口连续性）
    const echoSignature = chapterStructuralSignature(chapterBody)
    ctx.recordEchoSignature(chapterNumber, echoSignature)
    if (options.skipCleanChapters && mechanicallyClean) {
      ctx.updateChapter(chapterNumber, {
        status: "skipped",
        dualPassScore: report.pass1.weightedScore,
        updatedAt: nowIso(),
      })
      ctx.emitProgress({
        skipped: countByStatus(state, "skipped"),
        done: countSettled(state),
        current: null,
      })
      return
    }

    await rewriteAndPersistDeAiChapterDraft(
      ctx,
      chapterNumber,
      filePath,
      content,
      chapterBody,
      report,
      avoidWordsHits,
      echoSignature,
    )
  } catch (error) {
    if (isAbortError(error)) {
      // 中止：中断残留回 pending，复跑时重新入队
      ctx.updateChapter(chapterNumber, { status: "pending", updatedAt: nowIso() })
      return
    }
    const message = toErrorMessage(error)
    ctx.updateChapter(chapterNumber, {
      status: "failed",
      lastError: message,
      updatedAt: nowIso(),
    })
    ctx.emitProgress({
      failed: countByStatus(state, "failed"),
      done: countSettled(state),
      current: null,
    })
  } finally {
    await ctx.flushPersist()
  }
}

/**
 * 一键批量去AI味：全书（或指定子集）逐章机械双遍 + LLM 改写，
 * 候选落草稿工件，accept 后才回填正式正文（Draft-first）。
 */
export async function runDeAiBatch(
  projectPath: string,
  options: DeAiBatchOptions,
): Promise<DeAiBatchSummary> {
  const startedAt = nowIso()
  const startedMs = Date.now()
  const setup = await prepareDeAiBatchRun(projectPath, options)
  const persistedInitial = sanitizeDeAiBatchState(
    await persistInitialDeAiBatchState({
      projectPath,
      state: setup.state,
      canResume: setup.canResume,
      initialPhase: setup.initialPhase,
      initialBatchId: setup.initialBatchId,
      forceFresh: setup.forceFresh,
      concurrency: setup.concurrency,
      now: nowIso,
    }),
  )
  const effectiveRemaining = deriveRemainingQueue(persistedInitial)
  if (persistedInitial.phase === "idle" || effectiveRemaining.length === 0) {
    return buildSummary(persistedInitial, startedAt, startedMs)
  }

  // 在独立工作副本上推进内存状态，避免就地修改已持久化快照对象引用。
  const state: DeAiBatchState = {
    ...persistedInitial,
    queue: [...persistedInitial.queue],
    perChapter: { ...persistedInitial.perChapter },
    ...(persistedInitial.echoSignatures
      ? { echoSignatures: { ...persistedInitial.echoSignatures } }
      : {}),
  }

  const persister = createDeAiChapterStatePersister(projectPath, state.batchId, nowIso)

  const progress: DeAiBatchProgress = {
    phase: "running",
    done: countSettled(state),
    total: state.queue.length,
    processed: countByStatus(state, "ready")
      + countByStatus(state, "accepted")
      + countByStatus(state, "rejected"),
    failed: countByStatus(state, "failed"),
    skipped: countByStatus(state, "skipped"),
    current: null,
    updatedAt: startedAt,
  }
  const emitProgress = (patch: Partial<DeAiBatchProgress>): void => {
    const next = { ...progress, ...patch, updatedAt: nowIso() }
    Object.assign(progress, next)
    try {
      options.onProgress?.(next)
    } catch (err) {
      // fire-and-forget：进度回调异常不中断批次
      logger.warn("de-ai-batch", "onProgress callback threw (non-fatal)", { error: toErrorMessage(err) })
    }
  }

  const updateChapter = (chapterNumber: number, patch: Partial<DeAiChapterState>): void => {
    const prev = state.perChapter[chapterNumber] ?? { status: "pending" as const, attempts: 0 }
    const timestamp = patch.updatedAt ?? nowIso()
    const nextChapter: DeAiChapterState = { ...prev, ...patch, updatedAt: timestamp }
    state.perChapter[chapterNumber] = nextChapter
    state.updatedAt = timestamp
    persister.persistChapter(chapterNumber, nextChapter)
  }

  const recordEchoSignature = (chapterNumber: number, signature: StructuralSignature): void => {
    state.echoSignatures = { ...state.echoSignatures, [chapterNumber]: signature }
    persister.persistEchoSignature(chapterNumber, signature)
  }

  const workerCtx: DeAiBatchWorkerContext = {
    projectPath,
    options,
    state,
    userPrompt: setup.userPrompt,
    avoidWords: setup.avoidWords,
    customSkill: setup.customSkill,
    tieredTable: setup.tieredTable,
    recordEchoSignature,
    flushPersist: () => persister.flush(),
    emitProgress,
    updateChapter,
  }

  await runBatch(
    effectiveRemaining,
    (chapterNumber) => processDeAiBatchChapter(workerCtx, chapterNumber),
    { concurrency: state.concurrency, signal: options.signal },
  )
  const finalPhase: DeAiBatchState["phase"] = options.signal?.aborted ? "paused" : "completed"
  state.phase = finalPhase
  state.updatedAt = nowIso()
  const finalState = await persister.flushAndFinalize(finalPhase, state)
  emitProgress({ phase: finalState.phase, current: null })
  return buildSummary(finalState, startedAt, startedMs)
}

function buildSummary(state: DeAiBatchState, startedAt: string, startedMs: number): DeAiBatchSummary {
  const failed: ChapterFailure[] = []
  for (const [key, chapter] of Object.entries(state.perChapter)) {
    const chapterNumber = Number(key)
    if (!isValidDeAiBatchChapterNumber(chapterNumber)) continue
    if (chapter.status === "failed") {
      failed.push({
        chapterNumber,
        error: chapter.lastError ?? "未知错误",
        retries: Math.max(0, chapter.attempts - 1),
        lastAttemptAt: chapter.updatedAt ?? state.updatedAt,
      })
    }
  }
  return {
    schemaVersion: DE_AI_BATCH_SCHEMA,
    batchId: state.batchId,
    phase: state.phase,
    total: state.queue.length,
    processed: countByStatus(state, "ready")
      + countByStatus(state, "accepted")
      + countByStatus(state, "rejected"),
    failed,
    skipped: countByStatus(state, "skipped"),
    durationMs: Date.now() - startedMs,
    startedAt,
    finishedAt: nowIso(),
  }
}

export interface DeAiBatchAcceptError {
  chapterNumber: number
  reason:
    | "draft_corrupt"
    | "draft_read_error"
    | "draft_schema_mismatch"
    | "draft_batch_mismatch"
    | "invalid_chapter_path"
    | "chapter_read_error"
  error: string
}

/** DI-2: 回填结果——conflicts = 因章节已被用户修改而拒绝回填的章节（skip + 冲突提示）；errors = 损坏/不可读/越界/批次不匹配诊断。 */
export interface DeAiBatchAcceptResult {
  accepted: number
  skipped: number
  conflicts: Array<{ chapterNumber: number; reason: "changed" }>
  errors: DeAiBatchAcceptError[]
}

interface PreparedDeAiAcceptChapter {
  chapterNumber: number
  filePath: string
  artifact: DeAiBatchDraftArtifact
}

interface AcceptedDeAiChapterRecord {
  chapterNumber: number
  filePath: string
  acceptedAt: string
}

function resolveAllowedDeAiBatchChapterPath(
  projectPath: string,
  targetPath: string,
): string | null {
  if (typeof projectPath !== "string" || typeof targetPath !== "string") return null
  if (!projectPath.trim() || !targetPath.trim()) return null
  if (/[\x00-\x1f\x7f]/.test(projectPath) || /[\x00-\x1f\x7f]/.test(targetPath)) return null
  if (hasUnsafeEncodedPathTokens(targetPath)) return null
  if (/[\\/]$/.test(targetPath.trim())) return null
  if (targetPath.split(/[\\/]+/).some((seg) => seg === "..")) return null

  const normProject = normalizeLexicalPath(projectPath)
  const normFile = normalizeLexicalPath(targetPath)
  if (!normProject || !normFile || isFilesystemRootPath(normProject)) return null

  const fileName = normFile.split("/").pop() ?? ""
  if (!fileName || fileName === ".md" || !/\.md$/i.test(fileName)) return null

  const base = normProject.replace(/\/+$/, "")
  const allowedRoots = [
    normalizeLexicalPath(`${base}/wiki/chapters`),
    normalizeLexicalPath(`${base}/QM/chapters`),
  ].filter((root): root is string => root !== null)

  const insideAllowedRoot = allowedRoots.some(
    (root) => isPathInside(normFile, root) && !arePathsEqual(normFile, root),
  )
  return insideAllowedRoot ? normFile : null
}

/** 校验批量去AI味写回目标路径严格位于当前项目的 `wiki/chapters` 或 `QM/chapters` 内且为 `.md` 文件（CWE-22 防护）。 */
export function isAllowedDeAiBatchChapterPath(
  projectPath: string,
  targetPath: string,
): boolean {
  return resolveAllowedDeAiBatchChapterPath(projectPath, targetPath) !== null
}

async function prepareDeAiAcceptCandidates(
  projectPath: string,
  state: DeAiBatchState,
  targets: readonly number[],
): Promise<{
  prepared: PreparedDeAiAcceptChapter[]
  skipped: number
  errors: DeAiBatchAcceptError[]
}> {
  const prepared: PreparedDeAiAcceptChapter[] = []
  let skipped = 0
  const errors: DeAiBatchAcceptError[] = []

  for (const chapterNumber of targets) {
    const chapter = isValidDeAiBatchChapterNumber(chapterNumber)
      ? state.perChapter[chapterNumber]
      : undefined
    if (!chapter || chapter.status !== "ready") {
      skipped += 1
      continue
    }
    const loadedDraft = await loadDeAiBatchDraftDetailed(projectPath, chapterNumber, state.batchId)
    if (!loadedDraft.artifact) {
      if (loadedDraft.reason === "missing") {
        skipped += 1
      } else {
        const reason: DeAiBatchAcceptError["reason"] =
          loadedDraft.reason === "corrupt"
            ? "draft_corrupt"
            : loadedDraft.reason === "schema_mismatch"
              ? "draft_schema_mismatch"
              : loadedDraft.reason === "batch_mismatch"
                ? "draft_batch_mismatch"
                : "draft_read_error"
        errors.push({ chapterNumber, reason, error: loadedDraft.error ?? "草稿工件不可读" })
      }
      continue
    }
    const artifact = loadedDraft.artifact
    if (!resolveAllowedDeAiBatchChapterPath(projectPath, artifact.sourcePath)) {
      logger.warn("de-ai-batch", "rejected unsafe draft sourcePath during accept", {
        chapterNumber,
        sourcePath: artifact.sourcePath,
      })
      errors.push({
        chapterNumber,
        reason: "invalid_chapter_path",
        error: `草稿源路径越界或非法，已拒绝：${artifact.sourcePath}`,
      })
      continue
    }
    const foundPath = await findUnifiedChapterFileByNumber(projectPath, chapterNumber)
    if (!foundPath) {
      skipped += 1
      continue
    }
    const safePath = resolveAllowedDeAiBatchChapterPath(projectPath, foundPath)
    if (!safePath) {
      logger.warn("de-ai-batch", "rejected unsafe chapter path during accept", {
        chapterNumber,
        filePath: foundPath,
      })
      errors.push({
        chapterNumber,
        reason: "invalid_chapter_path",
        error: `章节写回路径越界或非法，已拒绝：${foundPath}`,
      })
      continue
    }
    prepared.push({ chapterNumber, filePath: safePath, artifact })
  }

  return { prepared, skipped, errors }
}

async function commitPreparedDeAiChapterWrites(input: {
  projectPath: string
  prepared: readonly PreparedDeAiAcceptChapter[]
  conflicts: DeAiBatchAcceptResult["conflicts"]
  errors: DeAiBatchAcceptError[]
  acceptedChapters: AcceptedDeAiChapterRecord[]
}): Promise<{ skipped: number }> {
  let skipped = 0
  await withProjectLock(input.projectPath, async () => {
    for (const item of input.prepared) {
      // DI-2 冲突守卫：在项目锁内以当前磁盘内容为真源与生成时快照比对（全文件等价判定，
      // 覆盖正文与 frontmatter/标题）；读取失败单独记入 errors 而不静默归并到 skipped。
      let currentContent: string
      try {
        currentContent = await readFile(item.filePath)
      } catch (err) {
        const error = toErrorMessage(err)
        logger.warn("de-ai-batch", "readFile chapter failed during accept conflict check", {
          chapterNumber: item.chapterNumber,
          filePath: item.filePath,
          error,
        })
        input.errors.push({ chapterNumber: item.chapterNumber, reason: "chapter_read_error", error })
        continue
      }
      const merged = replaceWholeChapterBodyIfUnchanged(
        currentContent,
        item.artifact.originalContent,
        item.artifact.candidateContent,
      )
      if (!merged.ok) {
        input.conflicts.push({ chapterNumber: item.chapterNumber, reason: merged.reason })
        skipped += 1
        continue
      }
      await writeFileAtomic(item.filePath, merged.merged)
      input.acceptedChapters.push({
        chapterNumber: item.chapterNumber,
        filePath: item.filePath,
        acceptedAt: nowIso(),
      })
    }
  })
  return { skipped }
}

async function persistAcceptedDeAiChapterStates(
  projectPath: string,
  batchId: string,
  acceptedChapters: readonly AcceptedDeAiChapterRecord[],
): Promise<void> {
  if (acceptedChapters.length === 0) return
  await updateDeAiBatchState(projectPath, (current) => {
    if (!current || current.batchId !== batchId || current.phase === "idle") return null
    const nextPerChapter = { ...current.perChapter }
    let changed = false
    for (const item of acceptedChapters) {
      const existing = nextPerChapter[item.chapterNumber]
      if (!existing) continue
      nextPerChapter[item.chapterNumber] = {
        ...existing,
        status: "accepted",
        updatedAt: item.acceptedAt,
      }
      changed = true
    }
    if (!changed) return null
    return {
      ...current,
      perChapter: nextPerChapter,
      updatedAt: nowIso(),
    }
  })
}

/**
 * 一键回填：仅 ready 状态的草稿写回章节文件（保留 frontmatter/标题）。
 * 返回 { accepted, skipped, conflicts, errors }（skipped = 非 ready / 工件缺失 / 文件缺失 / 冲突；errors = 草稿损坏/批次不匹配/路径越界/正文读取失败）。
 *
 * DI-2 + DISC-006:
 * - Phase 1 校验批次身份与路径白名单（CWE-22 防护）；
 * - Phase 2 在项目互斥锁内 re-read 磁盘并与生成时快照比对，未变更则经 writeFileAtomic 原子落盘；
 * - 落盘后单次失效章节缓存并同步 FTS，最后经锁内增量合并回写 status.json，避免并发覆写。
 */
export async function acceptAllDeAiBatchDrafts(
  projectPath: string,
  options: { chapterNumbers?: number[] } = {},
): Promise<DeAiBatchAcceptResult> {
  const state = await loadDeAiBatchState(projectPath)
  if (!state) return { accepted: 0, skipped: 0, conflicts: [], errors: [] }
  const rawTargets = options.chapterNumbers ?? Object.keys(state.perChapter).map(Number)
  const targets = [...new Set(rawTargets)]

  const phase1 = await prepareDeAiAcceptCandidates(projectPath, state, targets)
  let skipped = phase1.skipped
  const conflicts: DeAiBatchAcceptResult["conflicts"] = []
  const errors = phase1.errors
  const acceptedChapters: AcceptedDeAiChapterRecord[] = []

  let writeError: unknown = null
  try {
    if (phase1.prepared.length > 0) {
      const phase2 = await commitPreparedDeAiChapterWrites({
        projectPath,
        prepared: phase1.prepared,
        conflicts,
        errors,
        acceptedChapters,
      })
      skipped += phase2.skipped
    }
  } catch (err) {
    writeError = err
  } finally {
    if (acceptedChapters.length > 0) {
      invalidateChapterCache(projectPath)
      const writtenPaths = acceptedChapters.map((c) => c.filePath)
      try {
        await syncWikiFtsAfterWrite(projectPath, writtenPaths)
      } catch (ftsErr) {
        logger.warn("de-ai-batch", "syncWikiFtsAfterWrite failed (non-fatal)", {
          projectPath,
          acceptedCount: writtenPaths.length,
          error: toErrorMessage(ftsErr),
        })
      }
    }
  }

  if (acceptedChapters.length > 0) {
    const persistPromise = persistAcceptedDeAiChapterStates(projectPath, state.batchId, acceptedChapters)
    if (writeError !== null) {
      await persistPromise.catch((saveErr) => {
        logger.warn("de-ai-batch", "persistAcceptedDeAiChapterStates failed after partial accept error", {
          projectPath,
          error: toErrorMessage(saveErr),
        })
      })
    } else {
      await persistPromise
    }
  }

  if (writeError !== null) {
    throw writeError
  }

  return { accepted: acceptedChapters.length, skipped, conflicts, errors }
}

/** 逐章 accept（单章兜底）。 */
export async function acceptDeAiBatchDraft(projectPath: string, chapterNumber: number): Promise<boolean> {
  const result = await acceptAllDeAiBatchDrafts(projectPath, { chapterNumbers: [chapterNumber] })
  return result.accepted === 1
}

/** 逐章 reject：锁内增量标记 rejected，不删源文件（工件保留供审计）。 */
export async function rejectDeAiBatchDraft(projectPath: string, chapterNumber: number): Promise<boolean> {
  if (!isValidDeAiBatchChapterNumber(chapterNumber)) return false
  const updated = await updateDeAiBatchState(projectPath, (current) => {
    if (!current) return null
    const chapter = current.perChapter[chapterNumber]
    if (!chapter || chapter.status !== "ready") return null
    const timestamp = nowIso()
    return {
      ...current,
      perChapter: {
        ...current.perChapter,
        [chapterNumber]: {
          ...chapter,
          status: "rejected",
          updatedAt: timestamp,
        },
      },
      updatedAt: timestamp,
    }
  })
  return updated !== null
}

/** 丢弃批次（锁内原子清空状态 + 清理草稿工件）。 */
export async function discardDeAiBatch(projectPath: string): Promise<boolean> {
  let chaptersToDelete: number[] = []
  const updated = await updateDeAiBatchState(projectPath, (current) => {
    if (!current) return null
    chaptersToDelete = Object.keys(current.perChapter).map(Number)
    return {
      ...current,
      phase: "idle",
      perChapter: {},
      queue: [],
      updatedAt: nowIso(),
    }
  })
  if (!updated) return false
  for (const chapterNumber of chaptersToDelete) {
    if (!isValidDeAiBatchChapterNumber(chapterNumber)) continue
    try {
      await deleteDeAiBatchDraft(projectPath, chapterNumber)
    } catch (err) {
      logger.warn("de-ai-batch", "discard draft file delete failed", {
        projectPath,
        chapterNumber,
        error: toErrorMessage(err),
      })
    }
  }
  return true
}
