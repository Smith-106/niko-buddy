import type { TFunction } from "i18next"
import { parseFrontmatter } from "@/lib/frontmatter"
import { parseChapterMeta } from "@/lib/novel/chapter/chapter-meta"
import { saveGenerationHistoryEntry } from "@/lib/novel/review/generation-history"
// ISS-20260709-009：孪生公共 runner 收敛（守卫/DI/runId/失败+收口）。
import {
  failReviewRun,
  finishCurrentReviewRunIfOwned,
  isEmptyReviewInput,
  newReviewRunId,
  resolveReviewRunActions,
} from "@/lib/novel/review/review-runner"
import { runSixDimensionReview, type SixReviewDimensionKey } from "@/lib/novel/review/dimension-review-adapter"
import {
  advanceReviewJobDoneWithDimensionResults,
  advanceReviewJobFailed,
  advanceReviewJobRunning,
} from "@/lib/novel/review/review-job-lifecycle"
import { runContinuityMechanicalPreflight } from "@/lib/novel/review/review-adapter"
import { flushContinuityMetrics } from "@/lib/llm-client"
import { logger, toErrorMessage } from "@/lib/utils"
import { getWikiStorePort, type NovelWikiStatePort } from "../host-port"
import { truncateReviewThinking } from "./review-thinking-publisher"
import type { WorkflowConfig } from "../control-plane/workflow-config-store"

const SIX_DIM_THINKING_BATCH_MS = 180

interface SixDimThinkingBatcher {
  publish: (dimensionKey: SixReviewDimensionKey, thinking: string) => void
  flush: () => void
  dispose: () => void
}

/**
 * 跨六维合并高频思考推流（leading-edge 首次立发 + 180ms 窗口批量合并 + 字符上限保护），
 * 将 6 维并发写 store 风暴收敛到 <= 5.5 Hz，结束或结果到达时立即 flush 保持 100% 完整。
 */
function createSixDimensionThinkingBatcher(
  runId: string,
  getReviewRun: () => NovelWikiStatePort["reviewRun"],
  finishReviewRun: NovelWikiStatePort["finishReviewRun"],
): SixDimThinkingBatcher {
  let pending: Partial<Record<SixReviewDimensionKey, string>> = {}
  let hasPending = false
  let lastActiveDimension: SixReviewDimensionKey | undefined
  let lastFlushedAt: number | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const flush = () => {
    clearTimer()
    if (!hasPending) return
    const batch = pending
    const activeDimension = lastActiveDimension
    pending = {}
    hasPending = false
    lastFlushedAt = Date.now()
    const current = getReviewRun()
    finishReviewRun(runId, {
      running: true,
      activeDimension,
      dimensionThinking: {
        ...(current?.dimensionThinking ?? {}),
        ...batch,
      },
    })
  }

  return {
    publish: (dimensionKey, thinking) => {
      pending[dimensionKey] = truncateReviewThinking(thinking)
      lastActiveDimension = dimensionKey
      hasPending = true
      const now = Date.now()
      if (lastFlushedAt === null || now - lastFlushedAt >= SIX_DIM_THINKING_BATCH_MS) {
        flush()
        return
      }
      if (timer === null) {
        timer = setTimeout(flush, Math.max(0, SIX_DIM_THINKING_BATCH_MS - (now - lastFlushedAt)))
      }
    },
    flush,
    dispose: clearTimer,
  }
}

interface StartSixDimensionReviewRunArgs {
  fileContent: string
  projectPath: string
  selectedFile: string
  t: TFunction
  onHistorySaved?: () => Promise<void> | void
  dimensionKey?: SixReviewDimensionKey
  /** G4 (39 号修复): 用户取消信号, 透传给 runSixDimensionReview。 */
  signal?: AbortSignal
  /** #206.7 / #169 Slot 1：透传已加载的 workflowConfig 快照，避免 pre_six_dim_review 重复读盘并保留题材配方。 */
  workflowConfig?: WorkflowConfig | null
  /**
   * ISS-20260709-023 (DC-7) 渐进式 DI: store 状态 API 注入。传入时直接使用,
   * 缺省回退 useWikiStore.getState() 保持向后兼容。
   */
  storeActions?: {
    setReviewRun: NovelWikiStatePort["setReviewRun"]
    finishReviewRun: NovelWikiStatePort["finishReviewRun"]
    getReviewRun: () => NovelWikiStatePort["reviewRun"]
  }
}

export async function startSixDimensionReviewRun({
  fileContent,
  projectPath,
  selectedFile,
  t,
  onHistorySaved,
  dimensionKey,
  signal,
  workflowConfig,
  storeActions,
}: StartSixDimensionReviewRunArgs): Promise<void> {
  // ISS-20260709-009：经公共 runner 收敛（语义等价）。
  if (isEmptyReviewInput(selectedFile, fileContent)) return

  // ISS-20260709-023 (DC-7) 渐进式 DI: 注入优先, 缺省回退 store（向后兼容）
  const { setReviewRun, finishReviewRun, getReviewRun } = resolveReviewRunActions(storeActions)

  const parsed = parseFrontmatter(fileContent)
  const meta = parsed.frontmatter ? parseChapterMeta(parsed.frontmatter as Record<string, unknown>) : null
  const runId = newReviewRunId()
  // G4 (39 号修复): 自建 controller 注册到 store, 供 UI 取消按钮级联 abort。
  const controller = new AbortController()
  const effectiveSignal = signal ?? controller.signal
  getWikiStorePort().setState({ reviewRunAbortController: controller })
  const currentRun = getReviewRun()
  const preservedDimensionResults = dimensionKey && currentRun?.filePath === selectedFile
    ? currentRun.dimensionResults ?? {}
    : {}
  setReviewRun({
    runId,
    projectPath,
    filePath: selectedFile,
    running: true,
    results: [],
    dimensionResults: preservedDimensionResults,
    dimensionThinking: {},
  })

  const thinkingBatcher = createSixDimensionThinkingBatcher(runId, getReviewRun, finishReviewRun)

  try {
    // U2: advance status.review_job (non-blocking; no-op if no Niko Buddy session status)
    void advanceReviewJobRunning(projectPath, meta?.chapterNumber).catch((err) => { logger.warn("six-dim-review", "advanceReviewJobRunning failed (non-blocking)", { error: toErrorMessage(err) }) })
    // G5 (39 号修复): UI 路径注入机械连续性预检结果, 激活 continuity 维度短路
    // (与 deep-chapter fold 同源: runContinuityMechanicalPreflight → priorReviewResults)。
    const priorReviewResults = await runContinuityMechanicalPreflight(
      projectPath,
      meta?.chapterNumber,
      { chapterText: fileContent },
    ).catch((err) => { logger.warn("six-dim-review", "runContinuityMechanicalPreflight failed, fallback empty", { error: toErrorMessage(err) }); return [] })
    const dimensionResults = await runSixDimensionReview({
      projectPath,
      chapterContent: fileContent,
      chapterNumber: meta?.chapterNumber,
      dimensionKeys: dimensionKey ? [dimensionKey] : undefined,
      signal: effectiveSignal,
      priorReviewResults,
      ...(workflowConfig !== undefined ? { workflowConfig } : {}),
      callbacks: {
        onDimensionProgress: (activeDimension, dimensionProgress) => {
          finishReviewRun(runId, { running: true, activeDimension, dimensionProgress })
        },
        onDimensionThinking: (dimKey, thinking) => {
          thinkingBatcher.publish(dimKey, thinking)
        },
        onDimensionResult: (dimKey, result) => {
          thinkingBatcher.flush()
          const current = getReviewRun()
          finishReviewRun(runId, {
            running: true,
            activeDimension: dimKey,
            dimensionResults: { ...(current?.dimensionResults ?? {}), [dimKey]: result },
          })
        },
        onMeasurementFingerprint: (fp) => {
          finishReviewRun(runId, { running: true, measurementFingerprint: fp })
        },
      },
    })
    thinkingBatcher.flush()

    const nextDimensionResults = {
      ...preservedDimensionResults,
      ...dimensionResults,
    }

    finishReviewRun(runId, {
      running: true,
      dimensionResults: nextDimensionResults,
      error: undefined,
    })
    await saveGenerationHistoryEntry(projectPath, {
      kind: "review",
      title: meta?.chapterNumber ? t("novel.review.historyEntryTitle", { chapter: meta.chapterNumber }) : t("novel.review.historyEntryTitleNoChapter"),
      chapterNumber: meta?.chapterNumber,
      sourcePath: selectedFile,
      results: [],
      dimensionResults: nextDimensionResults,
    })
    await onHistorySaved?.()
    // G4 (39 号修复): abort 被 streamChat onDone 正常返回 + 逐维 try/catch 吞掉,
    // 不会 reject — 完成后必须显式检查 effectiveSignal.aborted 才能正确标记取消。
    if (effectiveSignal.aborted) {
      finishReviewRun(runId, {
        running: false,
        error: t("novel.review.runFailed"),
      })
      return
    }
    void advanceReviewJobDoneWithDimensionResults(
      projectPath,
      nextDimensionResults,
      "six-dim review finished (non-blocking)",
    ).catch((err) => { logger.warn("six-dim-review", "advanceReviewJobDoneWithDimensionResults failed (non-blocking)", { error: toErrorMessage(err) }) })
  } catch (error) {
    // F-16 (CWE-532): message-only to avoid leaking provider request details.
    // ISS-20260709-009：经公共 runner 收敛（保持 advanceReviewJobFailed 副作用顺序）。
    thinkingBatcher.flush()
    failReviewRun("Six-Dim Review", "六维审查失败", error, finishReviewRun, runId, t("novel.review.runFailed"))
    void advanceReviewJobFailed(
      projectPath,
      toErrorMessage(error),
    ).catch((err) => { logger.warn("six-dim-review", "advanceReviewJobFailed failed (non-blocking)", { error: toErrorMessage(err) }) })
  } finally {
    thinkingBatcher.flush()
    thinkingBatcher.dispose()
    getWikiStorePort().setState({ reviewRunAbortController: null })
    // ISS-20260709-009：经公共 runner 收口（仅本 run 才覆盖，防跨 run）。
    const current = getReviewRun()
    if (current) {
      finishCurrentReviewRunIfOwned(getReviewRun, finishReviewRun, runId, {
        running: false,
        results: current.results,
        dimensionResults: current.dimensionResults,
        activeDimension: undefined,
      })
    }
    if (typeof flushContinuityMetrics === "function") await flushContinuityMetrics()
  }
}
