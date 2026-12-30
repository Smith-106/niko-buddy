// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * BookAnalysisVisualCharts — 拆文库「核心角色戏份权重天际线 + 拆书章节字数节奏图」。
 *
 * 100% SSR 安全（`renderToStaticMarkup` 下输出语义降级条图，不触发 React.lazy 挂起）；
 * 浏览器/Tauri WebView 下懒加载 `book-analysis-echarts.tsx`（按需 echarts/core）。
 */

import { lazy, Suspense, useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { BarChart3, Flame, Users } from "lucide-react"
import type { DismantlingChapter, ExtractedCharacter } from "@/lib/novel/character"
import { PAYOFF_TYPE_LABELS, STORY_HOOK_LABELS, type BookStructureProfile, type PayoffType, type StoryHookType } from "@/lib/novel/book-analysis"
import { canRenderCanvasCharts, useVisualThemePalette } from "@/lib/visual-theme-palette"

const LazyBookAnalysisCharacterWeightCanvas = lazy(() =>
  import("./book-analysis-echarts").then((m) => ({ default: m.BookAnalysisCharacterWeightCanvas })),
)
const LazyBookAnalysisChapterRhythmCanvas = lazy(() =>
  import("./book-analysis-echarts").then((m) => ({ default: m.BookAnalysisChapterRhythmCanvas })),
)

export interface CharacterWeightBar {
  readonly id: string
  readonly name: string
  readonly importance: number
  readonly appearanceCount: number
  readonly category: ExtractedCharacter["category"]
  readonly categoryLabel: string
}

export type ChapterRhythmMetric = "words" | "tension" | "dialogue"

export interface ChapterRhythmBar {
  readonly id: string
  readonly chapterNumber: number
  readonly label: string
  readonly title: string
  readonly charCount: number
  readonly status: DismantlingChapter["status"]
  readonly tensionScore?: number
  readonly dialogueRatio?: number
  readonly payoffType?: PayoffType
  readonly hookType?: StoryHookType
}

export interface BookAnalysisVisualSeries {
  readonly topCharacters: readonly CharacterWeightBar[]
  readonly categoryCounts: Readonly<Record<ExtractedCharacter["category"], number>>
  readonly chapterRhythm: readonly ChapterRhythmBar[]
  readonly totalChapters: number
  readonly avgCharCount: number
  readonly avgTension: number | null
  readonly avgDialoguePct: number | null
  readonly hasStructureMetrics: boolean
}

function resolveCategoryLabel(cat: ExtractedCharacter["category"], t: TFunction): string {
  switch (cat) {
    case "protagonist":
      return t("visualStudio.bookAnalysis.categoryProtagonist")
    case "antagonist":
      return t("visualStudio.bookAnalysis.categoryAntagonist")
    case "supporting":
      return t("visualStudio.bookAnalysis.categorySupporting")
    case "minor":
    default:
      return t("visualStudio.bookAnalysis.categoryMinor")
  }
}

const EMPTY_CHARACTERS: readonly ExtractedCharacter[] = []
const EMPTY_CHAPTERS: readonly DismantlingChapter[] = []

/** 纯函数：将拆书提取角色与拆书切分章节（可选叠加商业结构画像）转换为权重天际线与节奏曲线数据。 */
export function deriveBookAnalysisVisualSeries(params: {
  readonly characters?: readonly ExtractedCharacter[]
  readonly chapters?: readonly DismantlingChapter[]
  readonly structureProfile?: BookStructureProfile | null
  readonly maxCharacters?: number
  readonly maxChapters?: number
  readonly chapterOffset?: number
  readonly resolveCategoryLabel?: (cat: ExtractedCharacter["category"]) => string
}): BookAnalysisVisualSeries {
  const characters = params.characters ?? EMPTY_CHARACTERS
  const chapters = params.chapters ?? EMPTY_CHAPTERS
  const structureProfile = params.structureProfile ?? null
  const maxCharacters = params.maxCharacters ?? 12
  const maxChapters = params.maxChapters ?? 30
  const chapterOffset = Math.max(0, params.chapterOffset ?? 0)
  const getCategoryLabel = params.resolveCategoryLabel ?? ((cat) => cat)

  const categoryCounts: Record<ExtractedCharacter["category"], number> = {
    protagonist: 0,
    antagonist: 0,
    supporting: 0,
    minor: 0,
  }
  for (const ch of characters) {
    categoryCounts[ch.category] = (categoryCounts[ch.category] ?? 0) + 1
  }

  const topCharacters: CharacterWeightBar[] = [...characters]
    .sort(
      (a, b) =>
        b.importance - a.importance ||
        b.appearanceCount - a.appearanceCount ||
        a.name.localeCompare(b.name, "zh-CN"),
    )
    .slice(0, maxCharacters)
    .map((ch) => ({
      id: ch.id,
      name: ch.name,
      importance: Math.max(0, ch.importance),
      appearanceCount: Math.max(0, ch.appearanceCount),
      category: ch.category,
      categoryLabel: getCategoryLabel(ch.category),
    }))

  const beatByChapter = new Map(
    (structureProfile?.chapterBeats ?? []).map((beat) => [beat.chapterNumber, beat]),
  )

  const allRhythmBars: ChapterRhythmBar[] =
    chapters.length > 0
      ? [...chapters]
          .sort((a, b) => a.chapterNumber - b.chapterNumber)
          .map((ch) => {
            const beat = beatByChapter.get(ch.chapterNumber)
            return {
              id: ch.id,
              chapterNumber: ch.chapterNumber,
              label: `Ch.${ch.chapterNumber}`,
              title: ch.title,
              charCount: ch.content.replace(/\s+/g, "").length,
              status: ch.status,
              ...(beat
                ? {
                    tensionScore: beat.tensionScore,
                    dialogueRatio: beat.dialogueRatio,
                    payoffType: beat.payoffType,
                    hookType: beat.hookType,
                  }
                : {}),
            }
          })
      : (structureProfile?.chapterBeats ?? [])
          .slice()
          .sort((a, b) => a.chapterNumber - b.chapterNumber)
          .map((beat) => ({
            id: beat.chapterId ?? `beat-${beat.chapterNumber}`,
            chapterNumber: beat.chapterNumber,
            label: `Ch.${beat.chapterNumber}`,
            title: beat.title,
            charCount: beat.charCount,
            status: "done" as const,
            tensionScore: beat.tensionScore,
            dialogueRatio: beat.dialogueRatio,
            payoffType: beat.payoffType,
            hookType: beat.hookType,
          }))

  const totalChapters = allRhythmBars.length
  const chapterRhythm =
    maxChapters <= 0 ? allRhythmBars : allRhythmBars.slice(chapterOffset, chapterOffset + maxChapters)

  // #126.6d: 全书统计基于未分页裁剪的 allRhythmBars 计算，而非当前分页窗口
  const avgCharCount =
    allRhythmBars.length > 0
      ? Math.round(allRhythmBars.reduce((sum, item) => sum + item.charCount, 0) / allRhythmBars.length)
      : 0

  const tensionItems = allRhythmBars.filter((item) => typeof item.tensionScore === "number")
  const dialogueItems = allRhythmBars.filter((item) => typeof item.dialogueRatio === "number")
  const avgTension =
    tensionItems.length > 0
      ? Math.round(
          (tensionItems.reduce((sum, item) => sum + (item.tensionScore ?? 0), 0) / tensionItems.length) * 10,
        ) / 10
      : null
  const avgDialoguePct =
    dialogueItems.length > 0
      ? Math.round(
          (dialogueItems.reduce((sum, item) => sum + (item.dialogueRatio ?? 0), 0) / dialogueItems.length) * 100,
        )
      : null

  return {
    topCharacters,
    categoryCounts,
    chapterRhythm,
    totalChapters,
    avgCharCount,
    avgTension,
    avgDialoguePct,
    hasStructureMetrics: tensionItems.length > 0,
  }
}

function CharacterWeightFallback({
  items,
  selectedCharacterId,
  compact = false,
  onSelectCharacter,
}: {
  readonly items: readonly CharacterWeightBar[]
  readonly selectedCharacterId: string | null
  readonly compact?: boolean
  readonly onSelectCharacter?: (characterId: string) => void
}) {
  const { t } = useTranslation()
  const maxImp = Math.max(10, ...items.map((item) => item.importance))
  if (compact) {
    return (
      <div data-testid="book-analysis-character-fallback" className="space-y-1.5">
        {items.map((item) => {
          const active = item.id === selectedCharacterId
          const pct = Math.max(8, Math.round((item.importance / maxImp) * 100))
          return (
            <div
              key={item.id}
              data-testid={`book-analysis-weight-bar-${item.id}`}
              title={t("visualStudio.bookAnalysis.weightTitle", { name: item.name, importance: item.importance })}
              className={`flex items-center gap-2 rounded-lg px-2 py-1 text-xs ${
                active ? "bg-primary/10 font-semibold text-foreground" : "text-foreground"
              }`}
            >
              <span className="w-24 shrink-0 truncate">{item.name} · {item.importance}</span>
              <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted/65">
                <div className="h-full rounded-full bg-primary/80" style={{ width: `${pct}%` }} />
              </div>
            </div>
          )
        })}
      </div>
    )
  }
  return (
    <div data-testid="book-analysis-character-fallback" className="space-y-1.5">
      {items.map((item) => {
        const active = item.id === selectedCharacterId
        const pct = Math.max(8, Math.round((item.importance / maxImp) * 100))
        return (
          <button
            key={item.id}
            type="button"
            data-testid={`book-analysis-weight-bar-${item.id}`}
            onClick={() => onSelectCharacter?.(item.id)}
            className={`flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-xs transition-colors ${
              active ? "bg-primary/10 font-semibold text-foreground" : "hover:bg-accent/50 text-foreground"
            }`}
          >
            <span className="w-20 shrink-0 truncate">{item.name}</span>
            <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted/65">
              <div className="h-full rounded-full bg-primary/80" style={{ width: `${pct}%` }} />
            </div>
            <span className="w-10 shrink-0 text-right tabular-nums text-[0.6875rem] text-muted-foreground">
              {item.importance}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function getMetricValue(item: ChapterRhythmBar, metric: ChapterRhythmMetric): number {
  if (metric === "tension") return item.tensionScore ?? 0
  if (metric === "dialogue") return Math.round((item.dialogueRatio ?? 0) * 100)
  return item.charCount
}

function ChapterRhythmFallback({
  items,
  avgCharCount,
  metric = "words",
}: {
  readonly items: readonly ChapterRhythmBar[]
  readonly avgCharCount: number
  readonly metric?: ChapterRhythmMetric
}) {
  const { t } = useTranslation()
  const maxVal = metric === "tension"
    ? 10
    : metric === "dialogue"
      ? 100
      : Math.max(1, ...items.map((item) => item.charCount))
  return (
    <div data-testid="book-analysis-rhythm-fallback" className="space-y-2">
      <div className="flex h-24 items-end gap-1 rounded-lg border border-border/60 bg-background/60 p-2">
        {items.map((item) => {
          const val = getMetricValue(item, metric)
          const title =
            metric === "tension"
              ? t("visualStudio.bookAnalysis.tooltipChapterTension", {
                  score: item.tensionScore ?? 0,
                  hook: item.hookType ? STORY_HOOK_LABELS[item.hookType] : "-",
                  payoff: item.payoffType ? PAYOFF_TYPE_LABELS[item.payoffType] : "-",
                })
              : metric === "dialogue"
                ? t("visualStudio.bookAnalysis.tooltipChapterDialogue", { pct: val })
                : t("visualStudio.bookAnalysis.chapterCharsTitle", { label: item.label, count: item.charCount })
          return (
            <div key={item.id} className="flex flex-1 flex-col items-center gap-1" title={title}>
              <div
                className="w-full rounded-t bg-primary/75"
                style={{ height: `${Math.max(10, Math.round((val / maxVal) * 68))}px` }}
              />
            </div>
          )
        })}
      </div>
      <p className="text-[0.6875rem] text-muted-foreground">
        {t("visualStudio.bookAnalysis.chapterRhythmSummary", {
          chapters: items.length,
          avg: avgCharCount.toLocaleString(),
        })}
      </p>
    </div>
  )
}

function GoldenThreeSummaryCard({ profile }: { readonly profile: BookStructureProfile }) {
  const { t } = useTranslation()
  const topHooks = (Object.entries(profile.hookCounts) as Array<[StoryHookType, number]>)
    .filter(([k, v]) => k !== "other" && v > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)

  return (
    <div
      data-testid="book-analysis-golden-three-card"
      className="editorial-paper-sheet flex flex-col gap-2 p-3.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2">
        <div className="flex items-center gap-1.5 font-semibold text-foreground">
          <Flame className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          <span>{t("visualStudio.bookAnalysis.goldenThreeTitle")}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1 text-[0.625rem] text-muted-foreground">
          <span className="rounded-full border border-border/70 bg-background/70 px-2 py-0.5 tabular-nums">
            {t("visualStudio.bookAnalysis.firstConflictOffset", { chars: profile.goldenThree.firstConflictCharOffset })}
          </span>
          <span className="rounded-full border border-border/70 bg-background/70 px-2 py-0.5 tabular-nums">
            {t("visualStudio.bookAnalysis.dilemmaChapter", { ch: profile.goldenThree.protagonistDilemmaChapter })}
          </span>
          <span className="rounded-full border border-border/70 bg-background/70 px-2 py-0.5 tabular-nums">
            {t("visualStudio.bookAnalysis.goldfingerChapter", { ch: profile.goldenThree.goldfingerOrHookChapter })}
          </span>
          <span className="rounded-full border border-border/70 bg-background/70 px-2 py-0.5 tabular-nums">
            {t("visualStudio.bookAnalysis.firstPayoffChapter", { ch: profile.goldenThree.firstPayoffChapter })}
          </span>
        </div>
      </div>
      <p className="text-[0.6875rem] text-muted-foreground">{profile.goldenThree.openingRetentionSummary}</p>
      <div className="flex flex-wrap items-center gap-2 text-[0.6875rem]">
        <span className="font-medium text-foreground">{t("visualStudio.bookAnalysis.highConceptLabel")}:</span>
        <span className="text-muted-foreground">{profile.worldviewGoldfinger.highConceptPitch}</span>
      </div>
      {topHooks.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[0.625rem]">
          <span className="font-medium text-foreground">{t("visualStudio.bookAnalysis.topHooksLabel")}:</span>
          {topHooks.map(([hookKey, count]) => (
            <span key={hookKey} className="rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 tabular-nums">
              {STORY_HOOK_LABELS[hookKey]} ×{count}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

export interface BookAnalysisVisualOverviewProps {
  readonly characters?: readonly ExtractedCharacter[]
  readonly dismantlingChapters?: readonly DismantlingChapter[]
  readonly structureProfile?: BookStructureProfile | null
  readonly dismantlingProjectTitle?: string | null
  readonly selectedCharacterId?: string | null
  readonly compact?: boolean
  readonly onSelectCharacter?: (characterId: string) => void
}

const CHAPTER_PAGE_SIZE = 30

function CharacterWeightPanel({
  series,
  selectedCharacterId,
  compact,
  canUseECharts,
  palette,
  onSelectCharacter,
}: {
  readonly series: BookAnalysisVisualSeries
  readonly selectedCharacterId: string | null
  readonly compact: boolean
  readonly canUseECharts: boolean
  readonly palette: ReturnType<typeof useVisualThemePalette>
  readonly onSelectCharacter?: (characterId: string) => void
}) {
  const { t } = useTranslation()
  const fallback = (
    <CharacterWeightFallback
      items={series.topCharacters}
      selectedCharacterId={selectedCharacterId}
      compact={compact}
      onSelectCharacter={onSelectCharacter}
    />
  )
  return (
    <div className="editorial-paper-sheet flex flex-col gap-2.5 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Users className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          <span>{t("visualStudio.bookAnalysis.characterWeightTitle", { count: series.topCharacters.length })}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1 text-[0.625rem] text-muted-foreground">
          {(["protagonist", "antagonist", "supporting", "minor"] as const).map((cat) =>
            series.categoryCounts[cat] > 0 ? (
              <span key={cat} className="rounded-full border border-border/70 bg-background/70 px-2 py-0.5 tabular-nums">
                {resolveCategoryLabel(cat, t)} {series.categoryCounts[cat]}
              </span>
            ) : null,
          )}
        </div>
      </div>
      {canUseECharts ? (
        <Suspense fallback={fallback}>
          <LazyBookAnalysisCharacterWeightCanvas
            items={series.topCharacters}
            selectedCharacterId={selectedCharacterId}
            palette={palette}
            compact={compact}
            onSelectCharacter={onSelectCharacter}
          />
        </Suspense>
      ) : (
        fallback
      )}
    </div>
  )
}

function resolveMetricAvgDisplay(
  activeMetric: ChapterRhythmMetric,
  series: BookAnalysisVisualSeries,
  t: TFunction,
): { label: string; value: number } {
  if (activeMetric === "tension" && series.avgTension !== null) {
    return {
      label: t("visualStudio.bookAnalysis.avgTensionLabel", { score: series.avgTension }),
      value: series.avgTension,
    }
  }
  if (activeMetric === "dialogue" && series.avgDialoguePct !== null) {
    return {
      label: t("visualStudio.bookAnalysis.avgDialogueLabel", { pct: series.avgDialoguePct }),
      value: series.avgDialoguePct,
    }
  }
  return {
    label: t("visualStudio.bookAnalysis.avgChapterChars", { count: series.avgCharCount.toLocaleString() }),
    value: series.avgCharCount,
  }
}

const METRIC_LABEL_KEYS: Readonly<Record<ChapterRhythmMetric, string>> = {
  words: "visualStudio.bookAnalysis.metricWords",
  tension: "visualStudio.bookAnalysis.metricTension",
  dialogue: "visualStudio.bookAnalysis.metricDialogue",
}

function ChapterRhythmPanel({
  series,
  dismantlingProjectTitle,
  activeMetric,
  chapterPage,
  pageCount,
  canUseECharts,
  palette,
  onMetricChange,
  onPageChange,
}: {
  readonly series: BookAnalysisVisualSeries
  readonly dismantlingProjectTitle: string | null
  readonly activeMetric: ChapterRhythmMetric
  readonly chapterPage: number
  readonly pageCount: number
  readonly canUseECharts: boolean
  readonly palette: ReturnType<typeof useVisualThemePalette>
  readonly onMetricChange: (m: ChapterRhythmMetric) => void
  readonly onPageChange: (page: number) => void
}) {
  const { t } = useTranslation()
  const avg = resolveMetricAvgDisplay(activeMetric, series, t)
  const showAllChapters = chapterPage < 0
  const fallback = (
    <ChapterRhythmFallback items={series.chapterRhythm} avgCharCount={series.avgCharCount} metric={activeMetric} />
  )
  return (
    <div className="editorial-paper-sheet flex flex-col gap-2.5 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <BarChart3 className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            <span>{t("visualStudio.bookAnalysis.chapterRhythmTitle", { count: series.chapterRhythm.length })}</span>
          </div>
          {dismantlingProjectTitle ? (
            <p className="mt-0.5 truncate text-[0.6875rem] text-muted-foreground">
              {t("visualStudio.bookAnalysis.dismantlingSource", { title: dismantlingProjectTitle })}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {series.hasStructureMetrics ? (
            <div className="inline-flex rounded-md border border-border/70 bg-background/80 p-0.5 text-[0.625rem]">
              {(["words", "tension", "dialogue"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  data-testid={`book-analysis-metric-${m}`}
                  onClick={() => onMetricChange(m)}
                  className={`rounded px-1.5 py-0.5 transition-colors ${
                    activeMetric === m ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {t(METRIC_LABEL_KEYS[m])}
                </button>
              ))}
            </div>
          ) : null}
          <span className="shrink-0 text-[0.6875rem] tabular-nums text-muted-foreground">{avg.label}</span>
        </div>
      </div>
      {pageCount > 1 ? (
        <div className="flex flex-wrap items-center gap-1 text-[0.625rem]">
          {Array.from({ length: pageCount }, (_, idx) => {
            const startCh = idx * CHAPTER_PAGE_SIZE + 1
            const endCh = Math.min(series.totalChapters, (idx + 1) * CHAPTER_PAGE_SIZE)
            return (
              <button
                key={idx}
                type="button"
                data-testid={`book-analysis-range-page-${idx}`}
                onClick={() => onPageChange(idx)}
                className={`rounded border px-1.5 py-0.5 tabular-nums ${
                  chapterPage === idx ? "border-primary bg-primary/10 font-medium text-foreground" : "border-border/70 text-muted-foreground"
                }`}
              >
                {startCh}–{endCh}
              </button>
            )
          })}
          <button
            type="button"
            data-testid="book-analysis-range-all"
            onClick={() => onPageChange(-1)}
            className={`rounded border px-1.5 py-0.5 ${
              showAllChapters ? "border-primary bg-primary/10 font-medium text-foreground" : "border-border/70 text-muted-foreground"
            }`}
          >
            {t("visualStudio.bookAnalysis.rangeAll")}
          </button>
        </div>
      ) : null}
      {canUseECharts ? (
        <Suspense fallback={fallback}>
          <LazyBookAnalysisChapterRhythmCanvas
            items={series.chapterRhythm}
            avgCharCount={series.avgCharCount}
            metric={activeMetric}
            avgMetricValue={avg.value}
            palette={palette}
          />
        </Suspense>
      ) : (
        fallback
      )}
    </div>
  )
}

export function BookAnalysisVisualOverview({
  characters = EMPTY_CHARACTERS,
  dismantlingChapters = EMPTY_CHAPTERS,
  structureProfile = null,
  dismantlingProjectTitle = null,
  selectedCharacterId = null,
  compact = false,
  onSelectCharacter,
}: BookAnalysisVisualOverviewProps) {
  const { t } = useTranslation()
  const palette = useVisualThemePalette()
  const [mounted, setMounted] = useState(false)
  const [rhythmMetric, setRhythmMetric] = useState<ChapterRhythmMetric>("words")
  const [chapterPage, setChapterPage] = useState<number>(0)

  useEffect(() => {
    setMounted(true)
  }, [])

  const showAllChapters = chapterPage < 0
  const series = useMemo(
    () =>
      deriveBookAnalysisVisualSeries({
        characters,
        chapters: dismantlingChapters,
        structureProfile,
        maxCharacters: compact ? 8 : 12,
        maxChapters: showAllChapters ? 0 : CHAPTER_PAGE_SIZE,
        chapterOffset: showAllChapters ? 0 : chapterPage * CHAPTER_PAGE_SIZE,
        resolveCategoryLabel: (cat) => resolveCategoryLabel(cat, t),
      }),
    [chapterPage, characters, compact, dismantlingChapters, showAllChapters, structureProfile, t],
  )

  if (series.topCharacters.length === 0 && series.chapterRhythm.length === 0 && !structureProfile) return null

  const activeMetric: ChapterRhythmMetric = series.hasStructureMetrics ? rhythmMetric : "words"
  const canUseECharts = mounted && canRenderCanvasCharts()
  const dualColumn = series.topCharacters.length > 0 && series.chapterRhythm.length > 0 && !compact
  const pageCount = Math.ceil(series.totalChapters / CHAPTER_PAGE_SIZE)

  return (
    <div className="space-y-3">
      <section
        data-testid="book-analysis-visual-overview"
        aria-label={t("visualStudio.bookAnalysis.overviewAria")}
        className={dualColumn ? "grid gap-4 lg:grid-cols-2" : "space-y-3"}
      >
        {series.topCharacters.length > 0 ? (
          <CharacterWeightPanel
            series={series}
            selectedCharacterId={selectedCharacterId}
            compact={compact}
            canUseECharts={canUseECharts}
            palette={palette}
            onSelectCharacter={onSelectCharacter}
          />
        ) : null}
        {series.chapterRhythm.length > 0 ? (
          <ChapterRhythmPanel
            series={series}
            dismantlingProjectTitle={dismantlingProjectTitle}
            activeMetric={activeMetric}
            chapterPage={chapterPage}
            pageCount={pageCount}
            canUseECharts={canUseECharts}
            palette={palette}
            onMetricChange={setRhythmMetric}
            onPageChange={setChapterPage}
          />
        ) : null}
      </section>
      {structureProfile && !compact ? <GoldenThreeSummaryCard profile={structureProfile} /> : null}
    </div>
  )
}
