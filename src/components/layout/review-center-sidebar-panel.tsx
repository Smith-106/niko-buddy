// SPDX-License-Identifier: GPL-3.0-only

import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { Activity, BookOpenCheck, ClipboardCheck, FilePenLine, Flame, Sparkles, Users } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { listDirectory, readFile } from "@/commands/fs"
import { extractChapterNumber, flattenMdFiles } from "@/lib/novel/chapter"
import { getOutlineThrillSoftGateRuntimeStatus, isThrillSoftGateAcknowledged } from "@/lib/novel/director"
import { SIX_REVIEW_DIMENSION_ORDER, summarizeScoringModels } from "@/lib/novel/review"
import { parseFrontmatter } from "@/lib/frontmatter"
import { PanelHeaderWithHelp } from "@/components/layout/panel-header-with-help"
import { ReviewDimensionNav } from "@/components/layout/review-dimension-nav"
import { ReviewDiagnosticsDisclosure } from "@/components/layout/review-diagnostics-disclosure"
import { logger, toErrorMessage } from "@/lib/utils"

const SIX_DIMENSIONS = SIX_REVIEW_DIMENSION_ORDER.map((key) => ({
  key,
  labelKey: `reviewCenter.dimension.${key}`,
}))

/** Track A = product gate-related dims; Track B = optional literary dims (split acceptance). */
const TRACK_A_KEYS = new Set(["consistency", "character", "continuity"])
const TRACK_B_KEYS = new Set(["thrill", "pacing", "pull"])
const TRACK_A_DIMENSIONS = SIX_DIMENSIONS.filter((d) => TRACK_A_KEYS.has(d.key))
const TRACK_B_DIMENSIONS = SIX_DIMENSIONS.filter((d) => TRACK_B_KEYS.has(d.key))

async function readFirstOutlinePreview(pp: string, n: number): Promise<string> {
  const candidates = [
    `${pp}/wiki/outlines/chapter-${n}-outline.md`,
    `${pp}/wiki/outlines/Chapter-${n}-Outline.md`,
    `${pp}/Chapter-${n}-Outline-FILLED.md`,
    `${pp}/Chapter-${n}-Outline.md`,
  ]
  for (const path of candidates) {
    try {
      const content = await readFile(path)
      if (content.trim()) return content
    } catch (err) {
      logger.warn("review-center-sidebar", "outline preview candidate read failed, trying next", { path, error: toErrorMessage(err) })
    }
  }
  return ""
}

function ReviewCenterTopNavButtons({
  selectedReviewDimension,
  onSelect,
}: {
  selectedReviewDimension: string | null
  onSelect: (dimension: string) => void
}) {
  const { t } = useTranslation()
  const btnCls = (active: boolean) =>
    `w-full rounded-lg px-3 py-2 text-left text-sm transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
      active ? "qm-selected" : "text-muted-foreground qm-hover"
    }`
  return (
    <div className="mb-3 space-y-1">
      <div className="mb-1.5 px-1 text-xs font-medium text-muted-foreground">
        {t("reviewCenter.aiReview")}
      </div>
      <button type="button" onClick={() => onSelect("ai-review")} className={btnCls(selectedReviewDimension === "ai-review")}>
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4" />
          <span>{t("reviewCenter.aiReview")}</span>
        </div>
      </button>
      <button type="button" onClick={() => onSelect("character-report")} className={btnCls(selectedReviewDimension === "character-report")}>
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4" />
          <span>{t("reviewCenter.characterHitReport")}</span>
        </div>
      </button>
      <button
        type="button"
        data-testid="review-center-book-optimization-tab"
        onClick={() => onSelect("book-optimization")}
        className={btnCls(selectedReviewDimension === "book-optimization")}
      >
        <div className="flex items-center gap-2">
          <BookOpenCheck className="h-4 w-4" />
          <span>{t("reviewCenter.bookOptimizationTab")}</span>
        </div>
      </button>
      <div className="mb-1 mt-2 px-1 text-xs font-medium text-muted-foreground">
        {t("reviewCenter.craftToolsGroup")}
      </div>
      <button
        type="button"
        data-testid="review-center-editorial-review-tab"
        onClick={() => onSelect("editorial-review")}
        className={btnCls(selectedReviewDimension === "editorial-review")}
      >
        <div className="flex items-center gap-2">
          <FilePenLine className="h-4 w-4" />
          <span>{t("reviewCenter.craftTabs.editorialReview")}</span>
        </div>
      </button>
      <button
        type="button"
        data-testid="review-center-style-radar-tab"
        onClick={() => onSelect("style-radar")}
        className={btnCls(selectedReviewDimension === "style-radar")}
      >
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4" />
          <span>{t("reviewCenter.craftTabs.styleRadar")}</span>
        </div>
      </button>
      <button
        type="button"
        data-testid="review-center-thrill-dashboard-tab"
        onClick={() => onSelect("thrill-dashboard")}
        className={btnCls(selectedReviewDimension === "thrill-dashboard")}
      >
        <div className="flex items-center gap-2">
          <Flame className="h-4 w-4" />
          <span>{t("reviewCenter.craftTabs.thrillDashboard")}</span>
        </div>
      </button>
    </div>
  )
}

const CHAPTER_READ_CONCURRENCY = 8

interface ReviewChapterOption {
  path: string
  label: string
}

function sortReviewChapterFiles<T extends { name: string }>(files: T[]): T[] {
  return [...files].sort((a, b) => {
    const aNum = extractChapterNumber(a.name)
    const bNum = extractChapterNumber(b.name)
    if (aNum !== null && bNum !== null && aNum !== bNum) return aNum - bNum
    if (aNum !== null && bNum === null) return -1
    if (aNum === null && bNum !== null) return 1
    return a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true })
  })
}

async function listReviewChapterFiles(
  projectPath: string,
  isCancelled: () => boolean,
): Promise<Array<{ name: string; path: string }>> {
  let qmSucceededEmpty = false
  try {
    const qmTree = await listDirectory(`${projectPath}/QM/chapters`)
    if (isCancelled()) return []
    const qmFiles = flattenMdFiles(qmTree)
    if (qmFiles.length > 0) return sortReviewChapterFiles(qmFiles)
    qmSucceededEmpty = true
  } catch (err) {
    logger.warn("review-center-sidebar", "QM/chapters unavailable, falling back to wiki/chapters", {
      error: toErrorMessage(err),
    })
    if (isCancelled()) return []
  }

  try {
    const wikiTree = await listDirectory(`${projectPath}/wiki/chapters`)
    if (isCancelled()) return []
    return sortReviewChapterFiles(flattenMdFiles(wikiTree))
  } catch (err) {
    if (qmSucceededEmpty) {
      logger.warn("review-center-sidebar", "legacy wiki/chapters unavailable after empty QM/chapters", {
        error: toErrorMessage(err),
      })
      return []
    }
    throw err
  }
}

async function readReviewChapterOptionsBounded(
  files: Array<{ name: string; path: string }>,
  isCancelled: () => boolean,
): Promise<ReviewChapterOption[]> {
  if (files.length === 0) return []
  const options = new Array<ReviewChapterOption>(files.length)
  let nextIndex = 0
  const workerCount = Math.min(CHAPTER_READ_CONCURRENCY, files.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < files.length && !isCancelled()) {
        const idx = nextIndex
        nextIndex += 1
        const file = files[idx]
        try {
          const content = await readFile(file.path)
          const parsed = parseFrontmatter(content)
          const fmTitle = typeof parsed.frontmatter?.title === "string" ? parsed.frontmatter.title.trim() : ""
          const headingTitle = parsed.body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? ""
          options[idx] = { path: file.path, label: fmTitle || headingTitle || file.name.replace(/\.md$/i, "") }
        } catch (err) {
          logger.warn("review-center-sidebar", "failed to read chapter title, falling back to filename", {
            path: file.path,
            error: toErrorMessage(err),
          })
          options[idx] = { path: file.path, label: file.name.replace(/\.md$/i, "") }
        }
      }
    }),
  )
  return options
}

function useReviewChapterOptions(
  projectPath: string | undefined,
  selectedFile: string | null,
  setSelectedReviewFilePath: (path: string) => void,
) {
  const [chapterOptions, setChapterOptions] = useState<ReviewChapterOption[]>([])
  const selectedFileRef = useRef(selectedFile)
  selectedFileRef.current = selectedFile

  useEffect(() => {
    if (!projectPath) {
      setChapterOptions([])
      setSelectedReviewFilePath("")
      return
    }
    let cancelled = false
    const isCancelled = () => cancelled
    void listReviewChapterFiles(projectPath, isCancelled)
      .then(async (files) => {
        if (cancelled) return
        const options = await readReviewChapterOptionsBounded(files, isCancelled)
        if (cancelled) return
        setChapterOptions(options)
        const activeSelectedFile = selectedFileRef.current
        const currentReviewFilePath = useWikiStore.getState().selectedReviewFilePath
        if (activeSelectedFile && options.some((option) => option.path === activeSelectedFile)) {
          setSelectedReviewFilePath(activeSelectedFile)
        } else if (currentReviewFilePath && options.some((option) => option.path === currentReviewFilePath)) {
          setSelectedReviewFilePath(currentReviewFilePath)
        } else {
          setSelectedReviewFilePath(options[0]?.path ?? "")
        }
      })
      .catch((err) => {
        logger.warn("review-center-sidebar", "failed to list chapters directory for review center", {
          error: toErrorMessage(err),
        })
        if (cancelled) return
        setChapterOptions([])
        setSelectedReviewFilePath("")
      })
    return () => {
      cancelled = true
    }
  }, [projectPath, setSelectedReviewFilePath])

  useEffect(() => {
    if (!selectedFile || chapterOptions.length === 0) return
    if (!chapterOptions.some((option) => option.path === selectedFile)) return
    if (useWikiStore.getState().selectedReviewFilePath === selectedFile) return
    setSelectedReviewFilePath(selectedFile)
  }, [selectedFile, chapterOptions, setSelectedReviewFilePath])

  return chapterOptions
}

function deriveReviewSummaryMetrics(dimensionResults: ReturnType<typeof useWikiStore.getState>["reviewRun"] extends infer R ? R extends { dimensionResults?: infer D } ? D : undefined : undefined) {
  const dimensionCounts: Record<string, number> = {}
  for (const dim of SIX_DIMENSIONS) {
    dimensionCounts[dim.key] = dimensionResults?.[dim.key]?.issues.length ?? 0
  }
  const totalBySeverity = { blocking: 0, high: 0, medium: 0, low: 0 }
  for (const key of SIX_REVIEW_DIMENSION_ORDER) {
    for (const issue of dimensionResults?.[key]?.issues ?? []) {
      if (issue.severity === "error") {
        totalBySeverity.high++
        if (key === "consistency") totalBySeverity.blocking++
      } else if (issue.severity === "warning") totalBySeverity.medium++
      else totalBySeverity.low++
    }
  }
  const scores = SIX_REVIEW_DIMENSION_ORDER
    .map((key) => dimensionResults?.[key]?.score)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b)
  const mid = Math.floor(scores.length / 2)
  const sixDimMedian =
    scores.length === 0 ? null : scores.length % 2 === 1 ? scores[mid] : (scores[mid - 1] + scores[mid]) / 2
  return {
    dimensionCounts,
    totalBySeverity,
    scoringModels: summarizeScoringModels(dimensionResults),
    sixDimMedian,
  }
}

export function ReviewCenterSidebarPanel() {
  const { t } = useTranslation()
  const selectedReviewDimension = useWikiStore((s) => s.selectedReviewDimension)
  const setSelectedReviewDimension = useWikiStore((s) => s.setSelectedReviewDimension)
  const reviewRun = useWikiStore((s) => s.reviewRun)
  const project = useWikiStore((s) => s.project)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const selectedReviewFilePath = useWikiStore((s) => s.selectedReviewFilePath)
  const setSelectedReviewFilePath = useWikiStore((s) => s.setSelectedReviewFilePath)
  const thrilSoftGateAcknowledgedByChapter = useWikiStore((s) => s.thrilSoftGateAcknowledgedByChapter)
  const setThrillSoftGateAcknowledged = useWikiStore((s) => s.setThrillSoftGateAcknowledged)
  const outlineThrillSoftGateEnabled = useWikiStore((s) => s.novelConfig.outlineThrillSoftGateEnabled !== false)
  const [outlinePreviewText, setOutlinePreviewText] = useState("")

  const chapterOptions = useReviewChapterOptions(project?.path, selectedFile, setSelectedReviewFilePath)

  const selectedChapterNumber = useMemo(() => {
    const m =
      selectedReviewFilePath.match(/(?:^|[\\/])(\d+)(?:[\\/]|$)/) ??
      selectedReviewFilePath.match(/chapter[-_]?(\d+)/i) ??
      selectedReviewFilePath.match(/(?:^|[^\d])(\d{1,3})(?:\.md)?$/i)
    if (!m?.[1]) return null
    const n = Number(m[1])
    return Number.isFinite(n) ? n : null
  }, [selectedReviewFilePath])

  const thrilAcknowledged = isThrillSoftGateAcknowledged(thrilSoftGateAcknowledgedByChapter, selectedChapterNumber)

  useEffect(() => {
    if (!project?.path || selectedChapterNumber == null) {
      setOutlinePreviewText("")
      return
    }
    let cancelled = false
    void readFirstOutlinePreview(project.path, selectedChapterNumber).then((content) => {
      if (!cancelled) setOutlinePreviewText(content)
    })
    return () => {
      cancelled = true
    }
  }, [project?.path, selectedChapterNumber])

  const thrilLiveStatus = useMemo(
    () =>
      getOutlineThrillSoftGateRuntimeStatus({
        outlineText: outlinePreviewText,
        chapter: selectedChapterNumber,
        enabled: outlineThrillSoftGateEnabled,
        ackMap: thrilSoftGateAcknowledgedByChapter,
      }),
    [outlinePreviewText, selectedChapterNumber, outlineThrillSoftGateEnabled, thrilSoftGateAcknowledgedByChapter],
  )

  const { dimensionCounts, totalBySeverity, scoringModels, sixDimMedian } = useMemo(
    () => deriveReviewSummaryMetrics(reviewRun?.dimensionResults),
    [reviewRun?.dimensionResults],
  )

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center border-b px-3 py-2">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <ClipboardCheck className="h-4 w-4 text-primary" />
          <PanelHeaderWithHelp title={t("reviewCenter.title")} helpKey="review" />
        </div>
      </div>

      <div className="flex-1 overflow-y-auto scroll-fade-bottom subtle-scroll px-2 py-3 pb-5">
        <div className="mb-3">
          <div className="mb-1.5 px-1 text-xs font-semibold text-muted-foreground">
            {t("reviewCenter.chapterTarget")}
          </div>
          <select
            aria-label={t("reviewCenter.chapterTarget")}
            value={selectedReviewFilePath}
            onChange={(event) => setSelectedReviewFilePath(event.target.value)}
            disabled={chapterOptions.length === 0 || (reviewRun?.running ?? false)}
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          >
            {chapterOptions.length === 0 ? (
              <option value="">{t("reviewCenter.noChapterAvailable")}</option>
            ) : (
              chapterOptions.map((option) => (
                <option key={option.path} value={option.path}>
                  {option.label}
                </option>
              ))
            )}
          </select>
        </div>

        <ReviewDimensionNav
          trackADimensions={TRACK_A_DIMENSIONS}
          trackBDimensions={TRACK_B_DIMENSIONS}
          selectedReviewDimension={selectedReviewDimension}
          dimensionCounts={dimensionCounts}
          blockingCount={totalBySeverity.blocking}
          sixDimMedian={sixDimMedian}
          running={Boolean(reviewRun?.running)}
          activeDimension={reviewRun?.activeDimension}
          scoringModels={scoringModels}
          onSelect={setSelectedReviewDimension}
        />

        <ReviewCenterTopNavButtons selectedReviewDimension={selectedReviewDimension} onSelect={setSelectedReviewDimension} />

        <ReviewDiagnosticsDisclosure
          outlineThrillSoftGateEnabled={outlineThrillSoftGateEnabled}
          selectedChapterNumber={selectedChapterNumber}
          thrilAcknowledged={thrilAcknowledged}
          thrilLiveStatus={thrilLiveStatus}
          measurementFingerprint={reviewRun?.measurementFingerprint}
          onToggleAck={() => setThrillSoftGateAcknowledged(selectedChapterNumber, !thrilAcknowledged)}
        />

        <div className="px-1 text-xs tabular-nums text-muted-foreground">
          {t("reviewCenter.stats", totalBySeverity)}
        </div>
      </div>
    </div>
  )
}
