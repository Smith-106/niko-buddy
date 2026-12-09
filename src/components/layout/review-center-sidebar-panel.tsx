// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import { ClipboardCheck, Sparkles, Users } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { listDirectory, readFile } from "@/commands/fs"
import { flattenMdFiles } from "@/lib/novel/chapter"
import { getOutlineThrillSoftGateRuntimeStatus, isThrillSoftGateAcknowledged, thrilAckChapterKey, THRILL_CHECKPOINT_LABELS, THRILL_CHECKPOINT_ORDER } from "@/lib/novel/director"
import { formatMeasurementFingerprintSummary } from "@/lib/novel/pipeline"
import { SIX_REVIEW_DIMENSION_ORDER, summarizeScoringModels } from "@/lib/novel/review"
import type { ThrillCheckStatus } from "@/lib/novel/director"
import { parseFrontmatter } from "@/lib/frontmatter"
import { PanelHeaderWithHelp } from "@/components/layout/panel-header-with-help"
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

function statusGlyph(status: ThrillCheckStatus): string {
  if (status === "pass") return "✓"
  if (status === "fail") return "!"
  return "?"
}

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
  const [chapterOptions, setChapterOptions] = useState<Array<{ path: string; label: string }>>([])
  const [outlinePreviewText, setOutlinePreviewText] = useState("")

  const selectedChapterNumber = useMemo(() => {
    const m = selectedReviewFilePath.match(/(?:^|[\\/])(\d+)(?:[\\/]|$)/)
      ?? selectedReviewFilePath.match(/chapter[-_]?(\d+)/i)
      ?? selectedReviewFilePath.match(/(?:^|[^\d])(\d{1,3})(?:\.md)?$/i)
    if (!m?.[1]) return null
    const n = Number(m[1])
    return Number.isFinite(n) ? n : null
  }, [selectedReviewFilePath])

  const thrilAcknowledged = isThrillSoftGateAcknowledged(
    thrilSoftGateAcknowledgedByChapter,
    selectedChapterNumber,
  )

  // M2: load chapter outline for live thril soft-gate (wiki first, then root FILLED)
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

  useEffect(() => {
    if (!project?.path) {
      setChapterOptions([])
      setSelectedReviewFilePath("")
      return
    }

    let cancelled = false

    void listDirectory(`${project.path}/wiki/chapters`)
      .then(async (tree) => {
        if (cancelled) return
        const files = flattenMdFiles(tree)
        const options = await Promise.all(files.map(async (file) => {
          try {
            const content = await readFile(file.path)
            const parsed = parseFrontmatter(content)
            const fmTitle = typeof parsed.frontmatter?.title === "string" ? parsed.frontmatter.title.trim() : ""
            const headingTitle = parsed.body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? ""
            const baseTitle = fmTitle || headingTitle || file.name.replace(/\.md$/i, "")
            const label = baseTitle
            return {
              path: file.path,
              label,
            }
          } catch (err) {
            logger.warn("review-center-sidebar", "failed to read chapter title, falling back to filename", {
              path: file.path,
              error: toErrorMessage(err),
            })
            return {
              path: file.path,
              label: file.name.replace(/\.md$/i, ""),
            }
          }
        }))
        setChapterOptions(options)
        const currentReviewFilePath = useWikiStore.getState().selectedReviewFilePath
        if (selectedFile && options.some((option) => option.path === selectedFile)) {
          setSelectedReviewFilePath(selectedFile)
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
  }, [project?.path, selectedFile, setSelectedReviewFilePath])

  const dimensionCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const dim of SIX_DIMENSIONS) {
      counts[dim.key] = reviewRun?.dimensionResults?.[dim.key]?.issues.length ?? 0
    }
    return counts
  }, [reviewRun?.dimensionResults])

  const totalBySeverity = useMemo(() => {
    const counts = { blocking: 0, high: 0, medium: 0, low: 0 }
    for (const key of SIX_REVIEW_DIMENSION_ORDER) {
      for (const issue of reviewRun?.dimensionResults?.[key]?.issues ?? []) {
        if (issue.severity === "error") {
          counts.high++
          // 阻塞 = P0 门控（Consistency）的 error 级问题。此前该字段声明后从不累加，
          // 侧栏「阻塞:N」恒为 0（findings-2 W-08），作者会把“没问题”当成“门控通过”。
          if (key === "consistency") counts.blocking++
        } else if (issue.severity === "warning") counts.medium++
        else counts.low++
      }
    }
    return counts
  }, [reviewRun?.dimensionResults])

  const scoringModels = useMemo(
    () => summarizeScoringModels(reviewRun?.dimensionResults),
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
          <div className="px-1 mb-2 text-xs font-medium text-muted-foreground uppercase tracking-wider">
            {t("reviewCenter.chapterTarget")}
          </div>
          <select
            aria-label={t("reviewCenter.chapterTarget")} value={selectedReviewFilePath}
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

        <div className="mb-3">
          <div className="px-1 mb-2 text-xs font-medium text-muted-foreground uppercase tracking-wider">
            {t("reviewCenter.aiReview")}
          </div>
          <button
            type="button"
            onClick={() => setSelectedReviewDimension("ai-review")}
            className={`w-full rounded-md px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              selectedReviewDimension === "ai-review" ? "qm-selected" : "text-muted-foreground qm-hover"
            }`}
          >
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4" />
              <span>{t("reviewCenter.aiReview")}</span>
            </div>
          </button>
          <button
            type="button"
            onClick={() => setSelectedReviewDimension("character-report")}
            className={`mt-1 w-full rounded-md px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              selectedReviewDimension === "character-report" ? "qm-selected" : "text-muted-foreground qm-hover"
            }`}
          >
            <div className="flex items-center gap-2">
              <Users className="h-4 w-4" />
              <span>{t("reviewCenter.characterHitReport")}</span>
            </div>
          </button>
        </div>

        <div className="mb-3" data-testid="outline-thril-soft-gate-live">
          <div className="px-1 mb-1 text-xs font-medium text-muted-foreground uppercase tracking-wider">
            {t("novel.settings.outlineThrillLiveStatusTitle")}
          </div>
          <p className="px-1 mb-2 text-xs leading-4 text-muted-foreground">
            {t("novel.settings.outlineThrillLiveStatusHint")}
          </p>
          {!outlineThrillSoftGateEnabled ? (
            <p className="px-1 text-xs text-muted-foreground">{t("novel.settings.outlineThrillSoftGateEnabled")}：{t("common.off")}</p>
          ) : (
            <>
              <div className="mb-1 flex flex-wrap gap-1 px-1 text-xs">
                {thrilLiveStatus.fix1Blocked ? (
                  <span className="rounded border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-destructive">{t("novel.settings.outlineThrillFix1Blocked")}</span>
                ) : thrilLiveStatus.allStructuralOk ? (
                  <span className="rounded border border-success/30 bg-success/10 px-1.5 py-0.5 text-success-foreground">{t("novel.settings.outlineThrillAllOk")}</span>
                ) : thrilLiveStatus.unknownCount > 0 ? (
                  <span className="rounded border border-border bg-muted/50 px-1.5 py-0.5 text-muted-foreground">{t("novel.settings.outlineThrillPending")}</span>
                ) : null}
              </div>
              <ul className="space-y-1 px-1 text-xs leading-4 text-muted-foreground">
                {(thrilLiveStatus.results.length > 0
                  ? thrilLiveStatus.results
                  : THRILL_CHECKPOINT_ORDER.map((id) => ({
                      id,
                      status: "unknown" as ThrillCheckStatus,
                      label: THRILL_CHECKPOINT_LABELS[id],
                    }))
                ).map((row) => (
                  <li key={row.id} className="flex gap-1.5" data-status={row.status}>
                    <span
                      className={`shrink-0 font-mono ${
                        row.status === "pass"
                          ? "text-success-foreground"
                          : row.status === "fail"
                            ? "text-destructive"
                            : "text-muted-foreground"
                      }`}
                      aria-hidden
                    >
                      {statusGlyph(row.status)}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="text-foreground/90">{row.label}</span>
                      {/* 判定依据是英文启发式标签，作者用不上，收进技术详情（批次三·13） */}
                      {"evidence" in row && (row as { evidence?: string }).evidence ? (
                        <details className="mt-0.5 text-xs text-muted-foreground">
                          <summary className="cursor-pointer">{t("common.techDetails")}</summary>
                          <span className="block font-mono">{(row as { evidence?: string }).evidence}</span>
                        </details>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <div className="mt-2 px-1">
            <button
              type="button"
              onClick={() => setThrillSoftGateAcknowledged(selectedChapterNumber, !thrilAcknowledged)}
              className={`w-full rounded-md border px-3 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                thrilAcknowledged
                  ? "border-success/40 bg-success/10 text-success-foreground"
                  : "border-input bg-background text-muted-foreground qm-hover"
              }`}
              aria-pressed={thrilAcknowledged}
              aria-label={
                thrilAcknowledged
                  ? t("novel.settings.outlineThrillAckDone", {
                      chapter: thrilAckChapterKey(selectedChapterNumber),
                    })
                  : t("novel.settings.outlineThrillAckButton")
              }
            >
              {thrilAcknowledged
                ? t("novel.settings.outlineThrillAckDone", {
                    chapter: thrilAckChapterKey(selectedChapterNumber),
                  })
                : t("novel.settings.outlineThrillAckButton")}
            </button>
            <p className="mt-1 text-xs leading-4 text-muted-foreground">
              {t("novel.settings.outlineThrillAckHint")}
            </p>
          </div>
        </div>

        <div className="mb-3" data-testid="measurement-fingerprint-sidebar">
          <div className="px-1 mb-1 text-xs font-medium text-muted-foreground uppercase tracking-wider">
            {t("reviewCenter.measurementFingerprintTitle")}
          </div>
          <p className="px-1 mb-2 text-xs leading-4 text-muted-foreground">
            {t("reviewCenter.measurementFingerprintHint")}
          </p>
          {reviewRun?.measurementFingerprint ? (
            <div className="mx-1 rounded-md border border-border/60 bg-muted/30 px-2 py-2">
              <p className="font-mono text-xs leading-4 text-muted-foreground break-all">
                {formatMeasurementFingerprintSummary(reviewRun.measurementFingerprint)}
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1 text-xs tabular-nums text-muted-foreground">
                <span className="rounded border px-1 py-0.5">
                  outline {reviewRun.measurementFingerprint.shape?.outlineChars ?? 0}
                </span>
                <span className="rounded border px-1 py-0.5">
                  ex {reviewRun.measurementFingerprint.shape?.styleExemplarCount ?? 0}
                </span>
                <span className="rounded border px-1 py-0.5">
                  recent {reviewRun.measurementFingerprint.shape?.recentChapterCount ?? 0}
                </span>
                {reviewRun.measurementFingerprint.packKind ? (
                  <span className="rounded border px-1 py-0.5 truncate max-w-[140px]" title={reviewRun.measurementFingerprint.packKind}>
                    {reviewRun.measurementFingerprint.packKind}
                  </span>
                ) : null}
              </div>
            </div>
          ) : (
            <p className="px-1 text-xs text-muted-foreground">
              {t("reviewCenter.measurementFingerprintEmpty")}
            </p>
          )}
        </div>

        <div className="mb-3">
          <div className="px-1 mb-1 text-xs font-medium text-muted-foreground uppercase tracking-wider">
            {t("reviewCenter.sixDimensions")}
          </div>
          <p className="px-1 mb-2 text-xs leading-4 text-muted-foreground">
            {t("reviewCenter.splitAcceptanceHint")}
          </p>
          {scoringModels.models.length > 0 || scoringModels.hasUnknown ? (
            <div className="px-1 mb-2 space-y-1" data-testid="review-scoring-models">
              <p className="text-xs leading-4 text-muted-foreground">
                {t("reviewCenter.scoringModel", {
                  models: scoringModels.models.length > 0
                    ? scoringModels.models.join(" / ")
                    : t("reviewCenter.scoringModelUnknown"),
                })}
              </p>
              {scoringModels.mixed ? (
                <p className="text-xs leading-4 text-warning-foreground" role="status" data-testid="review-scoring-models-mixed">
                  {t("reviewCenter.scoringModelMixed")}
                </p>
              ) : null}
            </div>
          ) : null}
          <div className="mb-2">
            <div className="px-1 mb-1 flex items-center gap-1.5 text-xs font-medium text-success-foreground">
              <span className="rounded border border-success/40 px-1 py-0.5">{t("reviewCenter.trackABadge")}</span>
              <span className="text-muted-foreground font-normal">{t("reviewCenter.trackAHint")}</span>
            </div>
            <div className="space-y-1">
              {TRACK_A_DIMENSIONS.map((dim) => (
                <button
                  key={dim.key}
                  type="button"
                  onClick={() => setSelectedReviewDimension(dim.key)}
                  className={`w-full rounded-md px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    selectedReviewDimension === dim.key ? "qm-selected" : "text-muted-foreground qm-hover"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <span className="truncate">{t(dim.labelKey)}</span>
                    </div>
                    {dimensionCounts[dim.key] > 0 && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-xs tabular-nums">{dimensionCounts[dim.key]}</span>
                    )}
                    {(reviewRun?.running && reviewRun.activeDimension === dim.key) && (
                      <span className="text-xs text-primary">{t(dim.labelKey)}</span>
                    )}
                  </div>
                </button>
              ))}
            </div>
          </div>
          <div className="mb-1">
            <div className="px-1 mb-1 flex items-center gap-1.5 text-xs font-medium text-kind-violet dark:text-kind-violet">
              <span className="rounded border border-kind-violet/40 px-1 py-0.5">{t("reviewCenter.trackBBadge")}</span>
              <span className="text-muted-foreground font-normal">{t("reviewCenter.trackBHint")}</span>
            </div>
            <div className="space-y-1">
              {TRACK_B_DIMENSIONS.map((dim) => (
                <button
                  key={dim.key}
                  type="button"
                  onClick={() => setSelectedReviewDimension(dim.key)}
                  className={`w-full rounded-md px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    selectedReviewDimension === dim.key ? "qm-selected" : "text-muted-foreground qm-hover"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <span className="truncate">{t(dim.labelKey)}</span>
                    </div>
                    {dimensionCounts[dim.key] > 0 && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-xs tabular-nums">{dimensionCounts[dim.key]}</span>
                    )}
                    {(reviewRun?.running && reviewRun.activeDimension === dim.key) && (
                      <span className="text-xs text-primary">{t(dim.labelKey)}</span>
                    )}
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="px-1 text-xs tabular-nums text-muted-foreground">
          {t("reviewCenter.stats", totalBySeverity)}
        </div>
      </div>
    </div>
  )
}
