// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * mobile-reader-simulator.tsx — 手机 6 寸竖屏读者沉浸模拟器与首屏折行密度视觉体检（Issue #168.F6）。
 *
 * 严格边界：
 *   1. 纯 CSS 6 寸竖屏阅读器视口：零外部重库、零网络请求、零静态导入 `src/lib/novel/canon/**`；
 *   2. 严格只读体检（Draft-first）：绝不静默改写或落盘正式正文，断段建议仅作只读参考；
 *   3. P2 诊断信号：永不覆盖 P0 Consistency 或 P1 Anti-AI 门控裁定。
 */

import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, BookOpen, Moon, Scissors, Smartphone, Sun, X } from "lucide-react"

import {
  DEFAULT_FIRST_SCREEN_CHARS,
  MOBILE_HEAT_BRICK_MIN_LINES,
  MOBILE_HEAT_WARN_MIN_LINES,
  MOBILE_PLATFORM_PRESETS,
  MOBILE_PLATFORM_PRESET_IDS,
  analyzeMobileReadingMetrics,
  suggestParagraphSplitPoints,
  type MobileFirstScreenVerdict,
  type MobileParagraphHeatLevel,
  type MobileParagraphMetric,
  type MobilePlatformPreset,
  type MobilePlatformPresetId,
  type MobileReadingMetricsReport,
  type MobileSplitSuggestionItem,
  type ParagraphSplitBoundaryKind,
} from "@/lib/novel/review"

export type MobileReaderThemeId = "day" | "night" | "sepia"

export interface MobileReaderSimulatorProps {
  readonly content: string
  readonly chapterNumber?: number
  readonly chapterTitle?: string
  readonly initialPreset?: MobilePlatformPresetId
  readonly initialTheme?: MobileReaderThemeId
  readonly firstScreenTargetChars?: number
  readonly onClose?: () => void
}

const THEME_IDS: readonly MobileReaderThemeId[] = ["day", "night", "sepia"]

const PRESET_DEFAULT_LABELS: Readonly<Record<MobilePlatformPresetId, string>> = {
  fanqie: "Fanqie (19/line)",
  qidian: "Qidian (17/line)",
  comfort: "Comfort (21/line)",
}

const THEME_DEFAULT_LABELS: Readonly<Record<MobileReaderThemeId, string>> = {
  day: "Day",
  night: "Night",
  sepia: "Sepia Paper",
}

const VERDICT_DEFAULT_LABELS: Readonly<Record<MobileFirstScreenVerdict, string>> = {
  airy: "Airy",
  balanced: "Balanced",
  dense: "Dense",
  wall: "Brick Wall",
}

const VERDICT_BADGE_CLASSES: Readonly<Record<MobileFirstScreenVerdict, string>> = {
  airy: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  balanced: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  dense: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  wall: "bg-destructive/15 text-destructive",
}

const HEAT_DEFAULT_LABELS: Readonly<Record<MobileParagraphHeatLevel, string>> = {
  normal: "Normal",
  warn: "Dense (8-10L)",
  brick: "Brick (11+L)",
}

const BOUNDARY_DEFAULT_LABELS: Readonly<Record<ParagraphSplitBoundaryKind, string>> = {
  sentence: "Sentence end",
  dialogue_turn: "Dialogue turn",
  clause: "Clause pause",
}

interface ThemeVisualTokens {
  readonly frameClass: string
  readonly screenClass: string
  readonly statusBarClass: string
  readonly bodyTextClass: string
  readonly mutedTextClass: string
  readonly warnBgClass: string
  readonly brickBgClass: string
}

const THEME_STYLES: Readonly<Record<MobileReaderThemeId, ThemeVisualTokens>> = {
  day: {
    frameClass: "border-slate-300 bg-slate-900",
    screenClass: "bg-[#ffffff] text-[#1f2937]",
    statusBarClass: "border-slate-200 bg-slate-50 text-slate-600",
    bodyTextClass: "text-[#1f2937]",
    mutedTextClass: "text-slate-500",
    warnBgClass: "border-l-amber-500 bg-amber-500/10",
    brickBgClass: "border-l-rose-600 bg-rose-500/12",
  },
  night: {
    frameClass: "border-slate-700 bg-slate-950",
    screenClass: "bg-[#14171f] text-[#d6dce6]",
    statusBarClass: "border-slate-800 bg-[#1b202b] text-slate-400",
    bodyTextClass: "text-[#d6dce6]",
    mutedTextClass: "text-slate-400",
    warnBgClass: "border-l-amber-400 bg-amber-400/15",
    brickBgClass: "border-l-rose-400 bg-rose-500/20",
  },
  sepia: {
    frameClass: "border-[#b8a47e] bg-[#2f281d]",
    screenClass: "bg-[#f4ecd8] text-[#3d3222]",
    statusBarClass: "border-[#e2d4b7] bg-[#ece0c4] text-[#6d5b40]",
    bodyTextClass: "text-[#3d3222]",
    mutedTextClass: "text-[#6d5b40]",
    warnBgClass: "border-l-amber-600 bg-amber-600/12",
    brickBgClass: "border-l-rose-700 bg-rose-700/14",
  },
}

function ThemeIcon({ theme }: { readonly theme: MobileReaderThemeId }) {
  if (theme === "day") return <Sun className="h-3 w-3" aria-hidden="true" />
  if (theme === "night") return <Moon className="h-3 w-3" aria-hidden="true" />
  return <BookOpen className="h-3 w-3" aria-hidden="true" />
}

function SimulatorHeader({
  presetId,
  themeId,
  onPresetChange,
  onThemeChange,
  onClose,
}: {
  readonly presetId: MobilePlatformPresetId
  readonly themeId: MobileReaderThemeId
  readonly onPresetChange: (next: MobilePlatformPresetId) => void
  readonly onThemeChange: (next: MobileReaderThemeId) => void
  readonly onClose?: () => void
}) {
  const { t } = useTranslation()
  return (
    <header className="editorial-paper-sheet flex flex-wrap items-center justify-between gap-3 p-4">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Smartphone className="h-4 w-4 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-foreground">
            {t("reviewCenter.mobileSimulator.title", {
              defaultValue: "6-Inch Mobile Reader Simulator",
            })}
          </h2>
          <span
            data-testid="mobile-simulator-readonly-badge"
            className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[0.6875rem] font-medium text-emerald-700 dark:text-emerald-300"
          >
            {t("reviewCenter.mobileSimulator.readOnlyBadge", {
              defaultValue: "Read-Only Preview",
            })}
          </span>
          <span
            data-testid="mobile-simulator-p2-badge"
            className="rounded-full bg-muted px-2 py-0.5 text-[0.6875rem] font-medium text-muted-foreground"
          >
            {t("reviewCenter.mobileSimulator.p2Badge", {
              defaultValue: "P2 Visual Check (<5ms)",
            })}
          </span>
        </div>
        <p className="text-xs text-muted-foreground">
          {t("reviewCenter.mobileSimulator.subtitle", {
            defaultValue:
              "Deterministic mobile wrap density, ~340-char first-screen fold line, and brick-wall detector.",
          })}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div
          role="tablist"
          aria-label={t("reviewCenter.mobileSimulator.presetSelectorLabel", {
            defaultValue: "Platform wrap preset",
          })}
          className="inline-flex flex-wrap rounded-md border border-border bg-background/80 p-0.5 text-xs"
        >
          {MOBILE_PLATFORM_PRESET_IDS.map((id) => {
            const preset = MOBILE_PLATFORM_PRESETS[id]
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={presetId === id}
                data-testid={`mobile-simulator-preset-${id}`}
                onClick={() => onPresetChange(id)}
                className={`rounded px-2.5 py-1 transition-colors ${
                  presetId === id ? "qm-selected font-medium" : "text-muted-foreground qm-hover"
                }`}
              >
                {t(`reviewCenter.mobileSimulator.preset.${id}`, {
                  chars: preset.charsPerLine,
                  defaultValue: PRESET_DEFAULT_LABELS[id],
                })}
              </button>
            )
          })}
        </div>

        <div
          role="tablist"
          aria-label={t("reviewCenter.mobileSimulator.themeSelectorLabel", {
            defaultValue: "Paper theme",
          })}
          className="inline-flex flex-wrap rounded-md border border-border bg-background/80 p-0.5 text-xs"
        >
          {THEME_IDS.map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={themeId === id}
              data-testid={`mobile-simulator-theme-${id}`}
              onClick={() => onThemeChange(id)}
              className={`inline-flex items-center gap-1 rounded px-2 py-1 transition-colors ${
                themeId === id ? "qm-selected font-medium" : "text-muted-foreground qm-hover"
              }`}
            >
              <ThemeIcon theme={id} />
              <span>
                {t(`reviewCenter.mobileSimulator.theme.${id}`, {
                  defaultValue: THEME_DEFAULT_LABELS[id],
                })}
              </span>
            </button>
          ))}
        </div>

        {onClose ? (
          <button
            type="button"
            data-testid="mobile-simulator-close"
            onClick={onClose}
            aria-label={t("reviewCenter.mobileSimulator.close", { defaultValue: "Close simulator" })}
            className="inline-flex items-center rounded-md border border-border p-1.5 text-muted-foreground transition-colors qm-hover"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </header>
  )
}

function SimulatorSummaryGrid({ report }: { readonly report: MobileReadingMetricsReport }) {
  const { t } = useTranslation()
  const { summary, preset } = report
  const dialoguePct = `${Math.round(summary.dialogueWhitespaceRatio * 100)}%`
  return (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
      <div
        data-testid="mobile-simulator-summary-first-screen"
        className="rounded-lg border border-border/60 bg-background/60 p-3"
      >
        <p className="text-[0.6875rem] text-muted-foreground">
          {t("reviewCenter.mobileSimulator.summaryFirstScreen", {
            chars: summary.firstScreenTargetChars,
            defaultValue: `First Screen (~${summary.firstScreenTargetChars})`,
          })}
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <span
            className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${VERDICT_BADGE_CLASSES[summary.firstScreenVerdict]}`}
          >
            {t(`reviewCenter.mobileSimulator.verdict.${summary.firstScreenVerdict}`, {
              defaultValue: VERDICT_DEFAULT_LABELS[summary.firstScreenVerdict],
            })}
          </span>
        </div>
      </div>

      <div
        data-testid="mobile-simulator-summary-brick"
        className="rounded-lg border border-border/60 bg-background/60 p-3"
      >
        <p className="text-[0.6875rem] text-muted-foreground">
          {t("reviewCenter.mobileSimulator.summaryBrickWalls", {
            minLines: MOBILE_HEAT_BRICK_MIN_LINES,
            defaultValue: `Brick Walls (${MOBILE_HEAT_BRICK_MIN_LINES}+L)`,
          })}
        </p>
        <p className="mt-1 text-base font-semibold tabular-nums text-destructive">
          {summary.brickParagraphCount}
        </p>
      </div>

      <div
        data-testid="mobile-simulator-summary-warn"
        className="rounded-lg border border-border/60 bg-background/60 p-3"
      >
        <p className="text-[0.6875rem] text-muted-foreground">
          {t("reviewCenter.mobileSimulator.summaryWarnBlocks", {
            minLines: MOBILE_HEAT_WARN_MIN_LINES,
            maxLines: MOBILE_HEAT_BRICK_MIN_LINES - 1,
            defaultValue: `Warn (${MOBILE_HEAT_WARN_MIN_LINES}-${MOBILE_HEAT_BRICK_MIN_LINES - 1}L)`,
          })}
        </p>
        <p className="mt-1 text-base font-semibold tabular-nums text-amber-600 dark:text-amber-300">
          {summary.warnParagraphCount}
        </p>
      </div>

      <div
        data-testid="mobile-simulator-summary-dialogue"
        className="rounded-lg border border-border/60 bg-background/60 p-3"
      >
        <p className="text-[0.6875rem] text-muted-foreground">
          {t("reviewCenter.mobileSimulator.summaryDialogueRatio", {
            defaultValue: "Dialogue Whitespace",
          })}
        </p>
        <p className="mt-1 text-base font-semibold tabular-nums text-foreground">{dialoguePct}</p>
      </div>

      <div
        data-testid="mobile-simulator-summary-lines"
        className="rounded-lg border border-border/60 bg-background/60 p-3"
      >
        <p className="text-[0.6875rem] text-muted-foreground">
          {t("reviewCenter.mobileSimulator.summaryTotalLines", {
            defaultValue: "Wrapped Lines",
          })}
        </p>
        <p className="mt-1 text-base font-semibold tabular-nums text-foreground">
          {summary.totalEstimatedLines}
          <span className="ml-1 text-xs font-normal text-muted-foreground">
            ({t("reviewCenter.mobileSimulator.charsPerLineUnit", {
              count: preset.charsPerLine,
              defaultValue: `${preset.charsPerLine}c/L`,
            })})
          </span>
        </p>
      </div>
    </div>
  )
}

function FirstScreenRedLine({ targetChars }: { readonly targetChars: number }) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="mobile-simulator-first-screen-line"
      role="separator"
      className="my-2 flex items-center gap-2 select-none"
    >
      <span className="h-px flex-1 border-t-2 border-dashed border-rose-500" aria-hidden="true" />
      <span className="rounded-full bg-rose-500 px-2 py-0.5 text-[0.625rem] font-semibold text-white">
        {t("reviewCenter.mobileSimulator.firstScreenLineLabel", {
          chars: targetChars,
          defaultValue: `First Screen Fold (~${targetChars} chars)`,
        })}
      </span>
      <span className="h-px flex-1 border-t-2 border-dashed border-rose-500" aria-hidden="true" />
    </div>
  )
}

function PhoneParagraphBlock({
  paragraph,
  preset,
  themeTokens,
  firstScreenTargetChars,
  isSelected,
  onSelect,
}: {
  readonly paragraph: MobileParagraphMetric
  readonly preset: MobilePlatformPreset
  readonly themeTokens: ThemeVisualTokens
  readonly firstScreenTargetChars: number
  readonly isSelected: boolean
  readonly onSelect: (paragraphIndex: number) => void
}) {
  const { t } = useTranslation()
  const heatTone =
    paragraph.heatLevel === "brick"
      ? `border-l-[3px] pl-2 ${themeTokens.brickBgClass}`
      : paragraph.heatLevel === "warn"
        ? `border-l-[3px] pl-2 ${themeTokens.warnBgClass}`
        : "border-l-[3px] border-l-transparent pl-2"
  const selectionRing = isSelected ? "ring-1 ring-primary" : ""
  const isFlagged = paragraph.heatLevel !== "normal"

  const cutoff = paragraph.crossesFirstScreenBoundary ? paragraph.firstScreenCutoffIndex : null
  const hasMidSplit = cutoff !== null && cutoff > 0 && cutoff < paragraph.text.length
  const endsExactlyAtFold = cutoff !== null && cutoff >= paragraph.text.length

  const textStyle = {
    fontSize: `${preset.fontSizePx}px`,
    lineHeight: preset.lineHeight,
    maxWidth: `${preset.charsPerLine}em`,
  }

  return (
    <div className="space-y-1">
      <div
        data-testid={`mobile-simulator-para-${paragraph.paragraphIndex}`}
        data-heat-level={paragraph.heatLevel}
        data-estimated-lines={paragraph.estimatedLines}
        onClick={isFlagged ? () => onSelect(paragraph.paragraphIndex) : undefined}
        className={`rounded-r py-1 pr-1.5 transition-colors ${heatTone} ${selectionRing} ${
          isFlagged ? "cursor-pointer" : ""
        }`}
      >
        {isFlagged ? (
          <div className="mb-1 flex items-center justify-between gap-1 text-[0.625rem]">
            <span
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-semibold ${
                paragraph.heatLevel === "brick"
                  ? "bg-rose-600 text-white"
                  : "bg-amber-500 text-slate-950"
              }`}
            >
              <AlertTriangle className="h-2.5 w-2.5" aria-hidden="true" />
              {t(`reviewCenter.mobileSimulator.heat.${paragraph.heatLevel}`, {
                defaultValue: HEAT_DEFAULT_LABELS[paragraph.heatLevel],
              })}
            </span>
            <span className={`font-mono ${themeTokens.mutedTextClass}`}>
              {t("reviewCenter.mobileSimulator.paragraphLinesTag", {
                index: paragraph.paragraphIndex,
                lines: paragraph.estimatedLines,
                defaultValue: `P${paragraph.paragraphIndex} - ${paragraph.estimatedLines}L`,
              })}
            </span>
          </div>
        ) : null}

        {hasMidSplit ? (
          <>
            <p className={`break-all indent-8 ${themeTokens.bodyTextClass}`} style={textStyle}>
              {paragraph.text.slice(0, cutoff)}
            </p>
            <FirstScreenRedLine targetChars={firstScreenTargetChars} />
            <p className={`break-all ${themeTokens.bodyTextClass}`} style={textStyle}>
              {paragraph.text.slice(cutoff)}
            </p>
          </>
        ) : (
          <p className={`break-all indent-8 ${themeTokens.bodyTextClass}`} style={textStyle}>
            {paragraph.text}
          </p>
        )}
      </div>

      {endsExactlyAtFold ? <FirstScreenRedLine targetChars={firstScreenTargetChars} /> : null}
    </div>
  )
}

function PhoneViewportFrame({
  report,
  themeId,
  chapterNumber,
  chapterTitle,
  selectedParagraphIndex,
  onSelectParagraph,
}: {
  readonly report: MobileReadingMetricsReport
  readonly themeId: MobileReaderThemeId
  readonly chapterNumber?: number
  readonly chapterTitle?: string
  readonly selectedParagraphIndex: number | null
  readonly onSelectParagraph: (paragraphIndex: number) => void
}) {
  const { t } = useTranslation()
  const themeTokens = THEME_STYLES[themeId]
  const headingLabel = chapterTitle
    ? chapterTitle
    : chapterNumber !== undefined
      ? t("reviewCenter.mobileSimulator.phoneHeaderChapter", {
          chapter: chapterNumber,
          defaultValue: `Chapter ${chapterNumber}`,
        })
      : t("reviewCenter.mobileSimulator.phoneHeaderDefaultTitle", {
          defaultValue: "Mobile Preview",
        })

  return (
    <div className="flex flex-col items-center">
      <section
        data-testid="mobile-simulator-phone-frame"
        data-theme={themeId}
        data-preset={report.preset.id}
        aria-label={t("reviewCenter.mobileSimulator.phoneViewportLabel", {
          defaultValue: "6-inch vertical mobile reader viewport",
        })}
        className={`w-[360px] max-w-full rounded-[2rem] border-4 p-2.5 shadow-lg transition-colors ${themeTokens.frameClass}`}
      >
        <div className="mx-auto mb-2 h-1.5 w-16 rounded-full bg-slate-600/70" aria-hidden="true" />
        <div
          data-testid="mobile-simulator-phone-screen"
          className={`flex h-[560px] flex-col overflow-hidden rounded-[1.35rem] transition-colors ${themeTokens.screenClass}`}
        >
          <div
            className={`flex items-center justify-between border-b px-3.5 py-2 text-[0.6875rem] ${themeTokens.statusBarClass}`}
          >
            <span className="truncate font-medium">{headingLabel}</span>
            <span className="shrink-0 font-mono tabular-nums">
              {t("reviewCenter.mobileSimulator.charsPerLineUnit", {
                count: report.preset.charsPerLine,
                defaultValue: `${report.preset.charsPerLine}c/L`,
              })}
            </span>
          </div>

          <div className="flex-1 space-y-2 overflow-y-auto px-4 py-3">
            {report.paragraphs.map((paragraph) => (
              <PhoneParagraphBlock
                key={paragraph.paragraphIndex}
                paragraph={paragraph}
                preset={report.preset}
                themeTokens={themeTokens}
                firstScreenTargetChars={report.summary.firstScreenTargetChars}
                isSelected={selectedParagraphIndex === paragraph.paragraphIndex}
                onSelect={onSelectParagraph}
              />
            ))}

            {!report.summary.firstScreenReached && report.paragraphs.length > 0 ? (
              <p
                data-testid="mobile-simulator-first-screen-short"
                className={`border-t border-dashed pt-2 text-center text-[0.6875rem] ${themeTokens.mutedTextClass}`}
              >
                {t("reviewCenter.mobileSimulator.firstScreenShortNote", {
                  current: report.summary.totalChars,
                  target: report.summary.firstScreenTargetChars,
                  defaultValue: `Within first screen (${report.summary.totalChars}/${report.summary.firstScreenTargetChars} chars)`,
                })}
              </p>
            ) : null}
          </div>
        </div>
      </section>

      <div className="mt-2.5 flex flex-wrap items-center justify-center gap-3 text-[0.6875rem] text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <span className="h-2 w-2 rounded-full bg-emerald-500" aria-hidden="true" />
          {t("reviewCenter.mobileSimulator.legendNormal", {
            maxLines: MOBILE_HEAT_WARN_MIN_LINES - 1,
            defaultValue: `Normal (<=${MOBILE_HEAT_WARN_MIN_LINES - 1}L)`,
          })}
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2 w-2 rounded-full bg-amber-500" aria-hidden="true" />
          {t("reviewCenter.mobileSimulator.legendWarn", {
            minLines: MOBILE_HEAT_WARN_MIN_LINES,
            maxLines: MOBILE_HEAT_BRICK_MIN_LINES - 1,
            defaultValue: `Warn (${MOBILE_HEAT_WARN_MIN_LINES}-${MOBILE_HEAT_BRICK_MIN_LINES - 1}L)`,
          })}
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2 w-2 rounded-full bg-rose-600" aria-hidden="true" />
          {t("reviewCenter.mobileSimulator.legendBrick", {
            minLines: MOBILE_HEAT_BRICK_MIN_LINES,
            defaultValue: `Brick (${MOBILE_HEAT_BRICK_MIN_LINES}+L)`,
          })}
        </span>
      </div>
    </div>
  )
}

function SplitSuggestionItemCard({
  item,
  onSelectParagraph,
}: {
  readonly item: MobileSplitSuggestionItem
  readonly onSelectParagraph: (paragraphIndex: number) => void
}) {
  const { t } = useTranslation()
  return (
    <li
      data-testid={`mobile-simulator-suggestion-${item.paragraphIndex}-${item.charOffset}`}
      onClick={() => onSelectParagraph(item.paragraphIndex)}
      className="cursor-pointer space-y-1.5 rounded-md border border-border/60 bg-background/80 p-2.5 text-xs transition-colors hover:border-primary/40"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`rounded-full px-1.5 py-0.5 text-[0.625rem] font-semibold ${
              item.heatLevel === "brick"
                ? "bg-destructive/15 text-destructive"
                : "bg-amber-500/15 text-amber-700 dark:text-amber-300"
            }`}
          >
            {t(`reviewCenter.mobileSimulator.heat.${item.heatLevel}`, {
              defaultValue: HEAT_DEFAULT_LABELS[item.heatLevel],
            })}
          </span>
          <span className="font-semibold text-foreground">
            {t("reviewCenter.mobileSimulator.suggestionParagraphTag", {
              index: item.paragraphIndex,
              lines: item.estimatedLines,
              defaultValue: `P${item.paragraphIndex} (${item.estimatedLines}L)`,
            })}
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.625rem] text-muted-foreground">
            {t("reviewCenter.mobileSimulator.suggestionOffsetTag", {
              offset: item.charOffset,
              defaultValue: `@${item.charOffset}`,
            })}
          </span>
        </div>
        <span className="rounded bg-muted px-1.5 py-0.5 text-[0.625rem] text-muted-foreground">
          {t(`reviewCenter.mobileSimulator.boundary.${item.boundaryKind}`, {
            defaultValue: BOUNDARY_DEFAULT_LABELS[item.boundaryKind],
          })}
        </span>
      </div>

      <div className="rounded bg-muted/40 px-2 py-1.5 font-mono text-[0.6875rem] leading-relaxed">
        <span className="text-foreground">{item.beforePreview}</span>
        <span className="mx-1 rounded bg-primary/15 px-1 text-[0.625rem] font-semibold text-primary">
          /
        </span>
        <span className="text-muted-foreground">{item.afterPreview}</span>
      </div>

      <div className="text-[0.6875rem] text-muted-foreground">
        {t("reviewCenter.mobileSimulator.suggestionLinesBefore", {
          lines: item.linesBeforeSplit,
          defaultValue: `Upper chunk ~${item.linesBeforeSplit} lines`,
        })}
      </div>
    </li>
  )
}

function SplitSuggestionsChecklist({
  report,
  selectedParagraphIndex,
  onSelectParagraph,
  onClearSelection,
}: {
  readonly report: MobileReadingMetricsReport
  readonly selectedParagraphIndex: number | null
  readonly onSelectParagraph: (paragraphIndex: number) => void
  readonly onClearSelection: () => void
}) {
  const { t } = useTranslation()

  const selectedParagraph = useMemo(
    () =>
      selectedParagraphIndex !== null
        ? report.paragraphs.find((p) => p.paragraphIndex === selectedParagraphIndex) ?? null
        : null,
    [report.paragraphs, selectedParagraphIndex],
  )

  const displayedSuggestions: readonly MobileSplitSuggestionItem[] = useMemo(() => {
    if (!selectedParagraph || selectedParagraph.heatLevel === "normal") {
      return report.splitSuggestions
    }
    const recomputed = suggestParagraphSplitPoints(selectedParagraph.text, report.preset.id)
    const heat = selectedParagraph.heatLevel
    return recomputed.map((item) => ({
      ...item,
      paragraphIndex: selectedParagraph.paragraphIndex,
      estimatedLines: selectedParagraph.estimatedLines,
      heatLevel: heat,
    }))
  }, [report.preset.id, report.splitSuggestions, selectedParagraph])

  return (
    <section
      data-testid="mobile-simulator-suggestions"
      className="editorial-paper-sheet flex flex-col space-y-3 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Scissors className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("reviewCenter.mobileSimulator.suggestionsHeading", {
            count: displayedSuggestions.length,
            defaultValue: `Read-Only Split Suggestions (${displayedSuggestions.length})`,
          })}
        </h3>
        {selectedParagraph ? (
          <button
            type="button"
            data-testid="mobile-simulator-clear-selection"
            onClick={onClearSelection}
            className="rounded border border-border bg-background px-2 py-0.5 text-[0.6875rem] text-muted-foreground hover:bg-muted"
          >
            {t("reviewCenter.mobileSimulator.clearSelection", {
              defaultValue: "Show All Paragraphs",
            })}
          </button>
        ) : null}
      </div>

      <p
        data-testid="mobile-simulator-readonly-notice"
        className="rounded-md border border-border/60 bg-muted/40 px-2.5 py-2 text-[0.6875rem] text-muted-foreground"
      >
        {t("reviewCenter.mobileSimulator.suggestionsReadOnlyNotice", {
          defaultValue:
            "Read-only guidance only: never edits chapter files automatically. Apply preferred paragraph breaks explicitly in the draft editor.",
        })}
      </p>

      {selectedParagraph ? (
        <div className="text-[0.6875rem] font-medium text-primary">
          {t("reviewCenter.mobileSimulator.selectedParagraphTitle", {
            index: selectedParagraph.paragraphIndex,
            lines: selectedParagraph.estimatedLines,
            defaultValue: `Focused on P${selectedParagraph.paragraphIndex} (${selectedParagraph.estimatedLines} lines)`,
          })}
        </div>
      ) : null}

      {displayedSuggestions.length === 0 ? (
        <p data-testid="mobile-simulator-suggestions-empty" className="text-xs text-muted-foreground">
          {t("reviewCenter.mobileSimulator.suggestionsEmpty", {
            defaultValue: "No dense or brick-wall paragraphs detected under the current preset.",
          })}
        </p>
      ) : (
        <ul data-testid="mobile-simulator-suggestions-list" className="max-h-[480px] space-y-2 overflow-y-auto pr-1">
          {displayedSuggestions.map((item) => (
            <SplitSuggestionItemCard
              key={`${item.paragraphIndex}-${item.charOffset}`}
              item={item}
              onSelectParagraph={onSelectParagraph}
            />
          ))}
        </ul>
      )}
    </section>
  )
}

/**
 * 手机 6 寸竖屏读者沉浸模拟器与首屏折行密度视觉体检组件（纯 CSS，只读，P2 诊断）。
 */
export function MobileReaderSimulator({
  content,
  chapterNumber,
  chapterTitle,
  initialPreset = "fanqie",
  initialTheme = "day",
  firstScreenTargetChars = DEFAULT_FIRST_SCREEN_CHARS,
  onClose,
}: MobileReaderSimulatorProps) {
  const { t } = useTranslation()
  const [presetId, setPresetId] = useState<MobilePlatformPresetId>(initialPreset)
  const [themeId, setThemeId] = useState<MobileReaderThemeId>(initialTheme)
  const [selectedParagraphIndex, setSelectedParagraphIndex] = useState<number | null>(null)

  const report = useMemo(
    () =>
      analyzeMobileReadingMetrics(content, {
        preset: presetId,
        firstScreenTargetChars,
      }),
    [content, presetId, firstScreenTargetChars],
  )

  const handleSelectParagraph = (paragraphIndex: number) => {
    setSelectedParagraphIndex((prev) => (prev === paragraphIndex ? null : paragraphIndex))
  }

  return (
    <div data-testid="mobile-reader-simulator" className="space-y-4">
      <SimulatorHeader
        presetId={presetId}
        themeId={themeId}
        onPresetChange={setPresetId}
        onThemeChange={setThemeId}
        onClose={onClose}
      />

      {report.paragraphs.length === 0 ? (
        <div
          data-testid="mobile-simulator-empty"
          className="rounded-lg border border-border/60 bg-background/60 p-6 text-center text-xs text-muted-foreground"
        >
          {t("reviewCenter.mobileSimulator.emptyState", {
            defaultValue: "No chapter text yet. Open or draft a chapter to preview mobile reading density.",
          })}
        </div>
      ) : (
        <>
          <SimulatorSummaryGrid report={report} />

          <div className="grid gap-4 lg:grid-cols-[minmax(320px,380px)_minmax(0,1fr)]">
            <PhoneViewportFrame
              report={report}
              themeId={themeId}
              chapterNumber={chapterNumber}
              chapterTitle={chapterTitle}
              selectedParagraphIndex={selectedParagraphIndex}
              onSelectParagraph={handleSelectParagraph}
            />
            <SplitSuggestionsChecklist
              report={report}
              selectedParagraphIndex={selectedParagraphIndex}
              onSelectParagraph={handleSelectParagraph}
              onClearSelection={() => setSelectedParagraphIndex(null)}
            />
          </div>

          <p
            data-testid="mobile-simulator-p2-note"
            className="text-[0.6875rem] text-muted-foreground"
          >
            {t("reviewCenter.mobileSimulator.p2NonBlockingNote", {
              defaultValue:
                "P2 visual ergonomics signal only: never overrides P0 Consistency or P1 Anti-AI gates, and never modifies formal chapters.",
            })}
          </p>
        </>
      )}
    </div>
  )
}
