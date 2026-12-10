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
import { BarChart3, Users } from "lucide-react"
import type { DismantlingChapter, ExtractedCharacter } from "@/lib/novel/character"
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

export interface ChapterRhythmBar {
  readonly id: string
  readonly chapterNumber: number
  readonly label: string
  readonly title: string
  readonly charCount: number
  readonly status: DismantlingChapter["status"]
}

export interface BookAnalysisVisualSeries {
  readonly topCharacters: readonly CharacterWeightBar[]
  readonly categoryCounts: Readonly<Record<ExtractedCharacter["category"], number>>
  readonly chapterRhythm: readonly ChapterRhythmBar[]
  readonly avgCharCount: number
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

/** 纯函数：将拆书提取角色与拆书切分章节转换为权重天际线与节奏曲线数据。 */
export function deriveBookAnalysisVisualSeries(params: {
  readonly characters?: readonly ExtractedCharacter[]
  readonly chapters?: readonly DismantlingChapter[]
  readonly maxCharacters?: number
  readonly maxChapters?: number
  readonly resolveCategoryLabel?: (cat: ExtractedCharacter["category"]) => string
}): BookAnalysisVisualSeries {
  const characters = params.characters ?? EMPTY_CHARACTERS
  const chapters = params.chapters ?? EMPTY_CHAPTERS
  const maxCharacters = params.maxCharacters ?? 12
  const maxChapters = params.maxChapters ?? 30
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

  const chapterRhythm: ChapterRhythmBar[] = [...chapters]
    .sort((a, b) => a.chapterNumber - b.chapterNumber)
    .slice(0, maxChapters)
    .map((ch) => ({
      id: ch.id,
      chapterNumber: ch.chapterNumber,
      label: `Ch.${ch.chapterNumber}`,
      title: ch.title,
      charCount: ch.content.replace(/\s+/g, "").length,
      status: ch.status,
    }))

  const avgCharCount =
    chapterRhythm.length > 0
      ? Math.round(chapterRhythm.reduce((sum, item) => sum + item.charCount, 0) / chapterRhythm.length)
      : 0

  return { topCharacters, categoryCounts, chapterRhythm, avgCharCount }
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
            <span className="w-10 shrink-0 text-right tabular-nums text-[11px] text-muted-foreground">
              {item.importance}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function ChapterRhythmFallback({
  items,
  avgCharCount,
}: {
  readonly items: readonly ChapterRhythmBar[]
  readonly avgCharCount: number
}) {
  const { t } = useTranslation()
  const maxChars = Math.max(1, ...items.map((item) => item.charCount))
  return (
    <div data-testid="book-analysis-rhythm-fallback" className="space-y-2">
      <div className="flex h-24 items-end gap-1 rounded-lg border border-border/60 bg-background/60 p-2">
        {items.map((item) => (
          <div
            key={item.id}
            className="flex flex-1 flex-col items-center gap-1"
            title={t("visualStudio.bookAnalysis.chapterCharsTitle", { label: item.label, count: item.charCount })}
          >
            <div
              className="w-full rounded-t bg-primary/75"
              style={{ height: `${Math.max(10, Math.round((item.charCount / maxChars) * 68))}px` }}
            />
          </div>
        ))}
      </div>
      <p className="text-[11px] text-muted-foreground">
        {t("visualStudio.bookAnalysis.chapterRhythmSummary", {
          chapters: items.length,
          avg: avgCharCount.toLocaleString(),
        })}
      </p>
    </div>
  )
}

export interface BookAnalysisVisualOverviewProps {
  readonly characters?: readonly ExtractedCharacter[]
  readonly dismantlingChapters?: readonly DismantlingChapter[]
  readonly dismantlingProjectTitle?: string | null
  readonly selectedCharacterId?: string | null
  readonly compact?: boolean
  readonly onSelectCharacter?: (characterId: string) => void
}

export function BookAnalysisVisualOverview({
  characters = EMPTY_CHARACTERS,
  dismantlingChapters = EMPTY_CHAPTERS,
  dismantlingProjectTitle = null,
  selectedCharacterId = null,
  compact = false,
  onSelectCharacter,
}: BookAnalysisVisualOverviewProps) {
  const { t } = useTranslation()
  const palette = useVisualThemePalette()
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  const series = useMemo(
    () =>
      deriveBookAnalysisVisualSeries({
        characters,
        chapters: dismantlingChapters,
        maxCharacters: compact ? 8 : 12,
        resolveCategoryLabel: (cat) => resolveCategoryLabel(cat, t),
      }),
    [characters, compact, dismantlingChapters, t],
  )

  if (series.topCharacters.length === 0 && series.chapterRhythm.length === 0) return null

  const canUseECharts = mounted && canRenderCanvasCharts()
  const dualColumn = series.topCharacters.length > 0 && series.chapterRhythm.length > 0 && !compact

  return (
    <section
      data-testid="book-analysis-visual-overview"
      aria-label={t("visualStudio.bookAnalysis.overviewAria")}
      className={dualColumn ? "grid gap-4 lg:grid-cols-2" : "space-y-3"}
    >
      {series.topCharacters.length > 0 ? (
        <div className="editorial-paper-sheet flex flex-col gap-2.5 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <Users className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
              <span>{t("visualStudio.bookAnalysis.characterWeightTitle", { count: series.topCharacters.length })}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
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
            <Suspense
              fallback={
                <CharacterWeightFallback
                  items={series.topCharacters}
                  selectedCharacterId={selectedCharacterId}
                  compact={compact}
                  onSelectCharacter={onSelectCharacter}
                />
              }
            >
              <LazyBookAnalysisCharacterWeightCanvas
                items={series.topCharacters}
                selectedCharacterId={selectedCharacterId}
                palette={palette}
                compact={compact}
                onSelectCharacter={onSelectCharacter}
              />
            </Suspense>
          ) : (
            <CharacterWeightFallback
              items={series.topCharacters}
              selectedCharacterId={selectedCharacterId}
              compact={compact}
              onSelectCharacter={onSelectCharacter}
            />
          )}
        </div>
      ) : null}

      {series.chapterRhythm.length > 0 ? (
        <div className="editorial-paper-sheet flex flex-col gap-2.5 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <BarChart3 className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                <span>{t("visualStudio.bookAnalysis.chapterRhythmTitle", { count: series.chapterRhythm.length })}</span>
              </div>
              {dismantlingProjectTitle ? (
                <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                  {t("visualStudio.bookAnalysis.dismantlingSource", { title: dismantlingProjectTitle })}
                </p>
              ) : null}
            </div>
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
              {t("visualStudio.bookAnalysis.avgChapterChars", { count: series.avgCharCount.toLocaleString() })}
            </span>
          </div>
          {canUseECharts ? (
            <Suspense
              fallback={
                <ChapterRhythmFallback items={series.chapterRhythm} avgCharCount={series.avgCharCount} />
              }
            >
              <LazyBookAnalysisChapterRhythmCanvas
                items={series.chapterRhythm}
                avgCharCount={series.avgCharCount}
                palette={palette}
              />
            </Suspense>
          ) : (
            <ChapterRhythmFallback items={series.chapterRhythm} avgCharCount={series.avgCharCount} />
          )}
        </div>
      ) : null}
    </section>
  )
}
