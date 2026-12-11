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
import { replaceWholeChapterBodyIfUnchanged } from "@/lib/chapter-selection"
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
} from "../chapter-utils"
import { withProjectLock } from "../novel-locks"
import { buildDeAiRewriteMessages, BUILTIN_DE_AI_SKILL_VERSION, resolveUnifiedDeAiRuntime } from "../de-ai-adapter"
import { runDeAiDualPass, formatDualPassPromptFragment } from "../de-ai-dual-pass"
import { classifyIntervention } from "../de-ai-intensity"
import { lockProtectedSpans, buildPreserveDirective } from "../de-ai-preserve-lock"
import { runDeAiSelfCheck } from "../de-ai-selfcheck"
import { overCorrectionReport, slopScore } from "../mechanical-slop-detector"
import {
  echoReportToText,
  chapterStructuralSignature,
  signaturesSimilar,
  type StructuralSignature,
} from "../narrative-echo-detector"
import { loadNovelProjectMeta } from "../project-meta"
import {
  appendRecoveryDirectives,
  checkPer1kRecovery,
  measurePer1kProfile,
} from "../voiceprint-target-profile"
import { isTransientLlmError, runBatch, runWithBackoff } from "./concurrency"
import { deleteDeAiBatchDraft, loadDeAiBatchDraftDetailed, saveDeAiBatchDraft } from "./drafts"
import {
  createDeAiBatchState,
  deriveRemainingQueue,
  loadDeAiBatchState,
  resumeDeAiBatchState,
  saveDeAiBatchState,
  updateDeAiBatchState,
} from "./resume"
import {
  DE_AI_BATCH_DEFAULT_CONCURRENCY,
  DE_AI_BATCH_MAX_CONCURRENCY,
  DE_AI_BATCH_MIN_CONCURRENCY,
  DE_AI_BATCH_SCHEMA,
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

function clampConcurrency(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DE_AI_BATCH_DEFAULT_CONCURRENCY
  return Math.min(DE_AI_BATCH_MAX_CONCURRENCY, Math.max(DE_AI_BATCH_MIN_CONCURRENCY, Math.floor(value)))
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

async function listAllChapterNumbers(projectPath: string): Promise<number[]> {
  const tree = await listDirectory(`${normalizePath(projectPath)}/wiki/chapters`)
  const files = flattenMdFiles(tree)
  const numbers = files
    .map((file) => extractChapterNumber(file.name.replace(/\.md$/, "")))
    .filter((value): value is number => value !== null)
  return [...new Set(numbers)].sort((a, b) => a - b)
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
  remaining: number[]
}

interface DeAiBatchWorkerContext {
  projectPath: string
  options: DeAiBatchOptions
  state: DeAiBatchState
  userPrompt: string | undefined
  avoidWords: readonly string[] | undefined
  customSkill: string | undefined
  tieredTable: DeAiBatchRunSetup["tieredTable"]
  persistState: () => void
  emitProgress: (patch: Partial<DeAiBatchProgress>) => void
  updateChapter: (chapterNumber: number, patch: Partial<DeAiChapterState>) => Promise<void>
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
  const concurrency = clampConcurrency(options.concurrency)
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

  const chapterNumbers = options.chapterNumbers ?? (await listAllChapterNumbers(projectPath))
  if (chapterNumbers.length === 0) {
    throw new Error("未找到可处理的章节（wiki/chapters 为空）")
  }

  // 状态：显式子集 → 新批次；否则恢复未完成批次
  const existing = options.chapterNumbers ? null : await loadDeAiBatchState(projectPath)
  const state = existing && existing.phase !== "completed" && existing.phase !== "idle"
    ? resumeDeAiBatchState(existing)
    : createDeAiBatchState({
        batchId: `de-ai-${Date.now()}`,
        queue: chapterNumbers,
        concurrency,
        genre,
      })
  state.concurrency = concurrency

  return {
    concurrency,
    userPrompt,
    avoidWords,
    customSkill,
    tieredTable,
    chapterNumbers,
    state,
    remaining: deriveRemainingQueue(state),
  }
}

async function rewriteAndPersistDeAiChapterDraft(
  ctx: DeAiBatchWorkerContext,
  chapterNumber: number,
  filePath: string,
  content: string,
  report: ReturnType<typeof runDeAiDualPass>,
  avoidWordsHits: Array<{ word: string; count: number }>,
): Promise<void> {
  const { projectPath, options, state, userPrompt, customSkill } = ctx
  // P1-2 preserve-lock: 改写前锁定关键内容（URL/数字/引号/角色名/时间词/对白标签）
  const lock = lockProtectedSpans(content)
  // 介入分级 (P0-2): light/medium/rewrite + cavitySkip 防过度改写。
  // 36 号: slopPenalty 直传机械层 slopScore (弃 highCount 代理);
  //        weightedScore 按 charCount 归一为每千字密度口径 (intensity 双轨)。
  const cavityBefore = overCorrectionReport(content)
  const slop = slopScore(content)
  const triage = classifyIntervention({
    slopPenalty: slop.slopPenalty,
    weightedScore: report.pass1.weightedScore,
    humanizerCavityScore: cavityBefore.humanizerCavityScore,
    sentenceLengthCV: cavityBefore.sentenceLengthCV,
    charCount: content.replace(/\s+/g, "").length,
  })

  // 53 号报告 P1-1: 改写前作者声纹画像 (targetProfile 未配置时零开销)
  const voiceprintBefore = options.targetProfile ? measurePer1kProfile(content) : []

  // P1-4 跨章回纹 (36 号接线, Track B soft): 注册本章签名, 查窗口回显, 注入改写提示
  const echoSignature = chapterStructuralSignature(content)
  const echoMatches = detectChapterEchoMatches(state, chapterNumber, echoSignature)
  state.echoSignatures = { ...state.echoSignatures, [chapterNumber]: echoSignature }
  ctx.persistState()
  const echoNote = echoReportToText(echoMatches, chapterNumber)

  const messages = buildDeAiRewriteMessages(lock.maskedText, customSkill, {
    userPrompt,
    dualPassFragment: appendRecoveryDirectives(
      formatDualPassPromptFragment(report, avoidWordsHits) + (echoNote ? `\n${echoNote}` : ""),
      content,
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

  // P1-2 还原占位符 + P1-3 自检（Track B soft 诊断，非门）
  const restored = lock.restore(candidate)
  const restoreCheck = lock.verify(restored)
  const selfcheck = runDeAiSelfCheck(content, restored)
  const cavityAfter = overCorrectionReport(restored)

  // 53 号报告 P1-1: 改写后复测欠靶恢复方向 (纯函数, 记录 recoveryDeltas /
  // recoveryStalled 供审计; 不进门控, 守 Draft-first — 恢复是生成层语义)
  const recoveryDeltas = options.targetProfile
    ? checkPer1kRecovery(voiceprintBefore, measurePer1kProfile(restored), options.targetProfile)
    : undefined

  const artifact: DeAiBatchDraftArtifact = {
    schemaVersion: DE_AI_BATCH_SCHEMA,
    batchId: state.batchId,
    chapterNumber,
    sourcePath: filePath,
    originalContent: content,
    candidateContent: restored,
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
  await ctx.updateChapter(chapterNumber, {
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
  await ctx.updateChapter(chapterNumber, { status: "running", attempts, updatedAt: nowIso() })
  ctx.emitProgress({ current: { chapterNumber, status: "running" } })
  try {
    const filePath = await findChapterFileByNumber(projectPath, chapterNumber)
    if (!filePath) throw new Error("章节文件不存在")
    const content = await readFile(filePath)
    if (!content.trim()) throw new Error("章节内容为空")

    const report = tieredTable
      ? runDeAiDualPass(content, { tieredTable })
      : runDeAiDualPass(content)
    const avoidWordsHits = scanAvoidWords(content, avoidWords ?? [])
    const mechanicallyClean = report.pass1.hits.length === 0 && avoidWordsHits.length === 0
    // 跨章回纹签名在跳过章上也注册（保持窗口连续性）
    state.echoSignatures = {
      ...state.echoSignatures,
      [chapterNumber]: chapterStructuralSignature(content),
    }
    ctx.persistState()
    if (options.skipCleanChapters && mechanicallyClean) {
      await ctx.updateChapter(chapterNumber, {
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
      report,
      avoidWordsHits,
    )
  } catch (error) {
    if (isAbortError(error)) {
      // 中止：中断残留回 pending，复跑时重新入队
      await ctx.updateChapter(chapterNumber, { status: "pending", updatedAt: nowIso() })
      return
    }
    const message = toErrorMessage(error)
    await ctx.updateChapter(chapterNumber, {
      status: "failed",
      lastError: message,
      updatedAt: nowIso(),
    })
    ctx.emitProgress({
      failed: countByStatus(state, "failed"),
      done: countSettled(state),
      current: null,
    })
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
  const { state, remaining } = setup
  if (remaining.length === 0) {
    state.phase = "completed"
    state.updatedAt = nowIso()
    await saveDeAiBatchState(projectPath, state)
    return buildSummary(state, startedAt, startedMs)
  }

  // 状态持久化串行化（读-改-写竞态防护：并发 worker 不交错 save）
  let saveChain: Promise<unknown> = Promise.resolve()
  const persistState = (): void => {
    saveChain = saveChain.then(() => saveDeAiBatchState(projectPath, state)).catch((err) => { logger.warn("de-ai-batch", "saveDeAiBatchState failed in queue", { projectPath, error: toErrorMessage(err) }) })
  }

  const progress: DeAiBatchProgress = {
    phase: "running",
    done: 0,
    total: setup.chapterNumbers.length,
    processed: 0,
    failed: 0,
    skipped: 0,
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

  const updateChapter = async (chapterNumber: number, patch: Partial<DeAiChapterState>): Promise<void> => {
    const prev = state.perChapter[chapterNumber] ?? { status: "pending" as const, attempts: 0 }
    state.perChapter[chapterNumber] = { ...prev, ...patch }
    state.updatedAt = nowIso()
    persistState()
  }

  const workerCtx: DeAiBatchWorkerContext = {
    projectPath,
    options,
    state,
    userPrompt: setup.userPrompt,
    avoidWords: setup.avoidWords,
    customSkill: setup.customSkill,
    tieredTable: setup.tieredTable,
    persistState,
    emitProgress,
    updateChapter,
  }

  await runBatch(
    remaining,
    (chapterNumber) => processDeAiBatchChapter(workerCtx, chapterNumber),
    { concurrency: setup.concurrency, signal: options.signal },
  )
  state.phase = options.signal?.aborted ? "paused" : "completed"
  state.updatedAt = nowIso()
  await saveChain
  await saveDeAiBatchState(projectPath, state)
  emitProgress({ phase: state.phase, current: null })
  return buildSummary(state, startedAt, startedMs)
}

function buildSummary(state: DeAiBatchState, startedAt: string, startedMs: number): DeAiBatchSummary {
  const failed: ChapterFailure[] = []
  for (const [key, chapter] of Object.entries(state.perChapter)) {
    if (chapter.status === "failed") {
      failed.push({
        chapterNumber: Number(key),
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
    const chapter = state.perChapter[chapterNumber]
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
    const foundPath = await findChapterFileByNumber(projectPath, chapterNumber)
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
    if (!Number.isSafeInteger(chapterNumber) || chapterNumber <= 0) continue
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
