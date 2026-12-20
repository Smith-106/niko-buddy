import type { TFunction } from "i18next"
import { parseFrontmatter } from "@/lib/frontmatter"
import { parseChapterMeta } from "@/lib/novel/chapter/chapter-meta"
import { reviewChapter } from "@/lib/novel/review/review-adapter"
// ISS-20260709-009：孪生公共 runner 收敛（守卫/DI/runId/失败+收口）。
import {
  failReviewRun,
  finishCurrentReviewRunIfOwned,
  isEmptyReviewInput,
  newReviewRunId,
  resolveReviewRunActions,
} from "@/lib/novel/review/review-runner"
import {
  checkReviewCompletionGate,
  computeChapterHash,
} from "@/lib/novel/review/review-completion-gate"
import { persistRevisionFeedbackForChapter, pickRevisionFeedbackFromReviewResults } from "@/lib/novel/review/revision-feedback"
import { saveGenerationHistoryEntry } from "@/lib/novel/review/generation-history"
import { getFileStem } from "@/lib/path-utils"
import { getOptionalWikiState, type NovelWikiStatePort } from "../host-port"
import { createReviewThinkingPublisher } from "./review-thinking-publisher"
import { yieldToBrowserFrame } from "../kernel/yield-to-browser"

interface StartNovelReviewRunArgs {
  fileContent: string
  projectPath: string
  selectedFile: string
  t: TFunction
  genre?: string
  onHistorySaved?: () => Promise<void> | void
  /**
   * ISS-20260709-023 (DC-7) 渐进式 DI: store 状态 API 注入。传入时直接使用,
   * 缺省回退 useWikiStore.getState() 保持向后兼容。逐步消除 lib 层对
   * useWikiStore 的直接耦合, 使编排函数可脱离 UI store 独立测试。
   */
  storeActions?: {
    setReviewRun: NovelWikiStatePort["setReviewRun"]
    finishReviewRun: NovelWikiStatePort["finishReviewRun"]
    getReviewRun: () => NovelWikiStatePort["reviewRun"]
  }
}

export interface ReviewChapterTarget {
  chapterNumber?: number
}

function parseChapterNumberFromSelectedFile(selectedFile: string): number | undefined {
  const stem = getFileStem(selectedFile).trim()
  const chineseChapter = stem.match(/第\s*0*(\d+)\s*章/)
  if (chineseChapter) return Number(chineseChapter[1])

  const slugChapter = stem.match(/chapter[-_\s]*0*(\d+)/i)
  if (slugChapter) return Number(slugChapter[1])

  const numericStem = stem.match(/^0*(\d+)$/)
  if (numericStem) return Number(numericStem[1])

  return undefined
}

export function resolveReviewChapterTarget(fileContent: string, selectedFile: string): ReviewChapterTarget {
  const parsed = parseFrontmatter(fileContent)
  const meta = parsed.frontmatter ? parseChapterMeta(parsed.frontmatter as Record<string, unknown>) : null
  const selectedChapterNumber = parseChapterNumberFromSelectedFile(selectedFile)

  return {
    chapterNumber: selectedChapterNumber ?? meta?.chapterNumber,
  }
}

export async function startNovelReviewRun({
  fileContent,
  projectPath,
  selectedFile,
  t,
  genre,
  onHistorySaved,
  storeActions,
}: StartNovelReviewRunArgs): Promise<void> {
  // ISS-20260709-009：经公共 runner 收敛（语义等价）。
  if (isEmptyReviewInput(selectedFile, fileContent)) return

  // ISS-20260709-023 (DC-7) 渐进式 DI: 注入优先, 缺省回退 store（向后兼容）
  const { setReviewRun, finishReviewRun, getReviewRun } = resolveReviewRunActions(storeActions)
  // WARN-06：使用 getOptionalWikiState() 而非会抛错的 getWikiStorePort()，保障仅注入 storeActions 的单测兼容。
  const resolvedGenre = genre?.trim() || getOptionalWikiState()?.novelConfig?.genre?.trim() || undefined

  const target = resolveReviewChapterTarget(fileContent, selectedFile)
  const runId = newReviewRunId()
  setReviewRun({ runId, projectPath, filePath: selectedFile, running: true, results: [] })
  await yieldToBrowserFrame()
  const thinkingPublisher = createReviewThinkingPublisher({
    publish: (thinking) => {
      finishReviewRun(runId, { running: true, thinking })
    },
  })

  try {
    const results = await reviewChapter(projectPath, fileContent, target.chapterNumber, {
      onThinking: (thinking) => {
        thinkingPublisher.publish(thinking)
      },
      ...(resolvedGenre ? { genre: resolvedGenre } : {}),
    })
    thinkingPublisher.flush()
    // 53 号报告 P1-3: critic 防伪完成门 (open-write-studio 模式)。gate 失败
    // → history 条目 gateStatus=incomplete (不宣称完成态), 审查结果仍展示
    // (Draft-first: 审查可看, 完成态不可宣称)。新字段 additive。
    const chapterHash = await computeChapterHash(fileContent)
    const gateResult = checkReviewCompletionGate({
      chapterHash,
      chapterBody: fileContent,
      results,
    })
    const gateStatus: "completed" | "incomplete" | "suspect" = gateResult.passed
      ? "completed"
      : gateResult.failures.includes("STALE_ARTIFACT") || gateResult.failures.includes("HOLLOW_PASS")
        ? "suspect"
        : "incomplete"
    finishReviewRun(runId, { running: true, results, error: undefined, gateStatus })
    await saveGenerationHistoryEntry(projectPath, {
      kind: "review",
      title: target.chapterNumber ? t("novel.review.historyEntryTitle", { chapter: target.chapterNumber }) : t("novel.review.historyEntryTitleNoChapter"),
      chapterNumber: target.chapterNumber,
      sourcePath: selectedFile,
      results,
      chapterHash,
      gateStatus,
    })
    await onHistorySaved?.()

    if (target.chapterNumber) {
      await persistRevisionFeedbackForChapter(
        projectPath,
        target.chapterNumber,
        "review",
        pickRevisionFeedbackFromReviewResults(results),
      )
    }
  } catch (error) {
    // F-16 (CWE-532): message-only to avoid leaking provider request details.
    // ISS-20260709-009：经公共 runner 收敛（先记日志再 flush，保持原顺序）。
    failReviewRun("Novel Review", "审查失败", error, finishReviewRun, runId, t("novel.review.runFailed"))
    thinkingPublisher.flush()
  } finally {
    thinkingPublisher.flush()
    // ISS-20260709-009：经公共 runner 收口（仅本 run 才覆盖，防跨 run）。
    const current = getReviewRun()
    if (current) {
      finishCurrentReviewRunIfOwned(getReviewRun, finishReviewRun, runId, {
        running: false,
        results: current.results,
      })
    }
  }
}
