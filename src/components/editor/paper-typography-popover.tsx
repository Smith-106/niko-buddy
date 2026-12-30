// SPDX-License-Identifier: GPL-3.0-only
// 独立 React.lazy 纸面排版浮层组件（#172.3 + #172.4）：
// 提供正文纸面字体/字号/行高/段距/首行缩进/版心宽度/打字机居中滚屏与今日手打净增/章节目标进度展示。
// 零静态导入 canon/**、settings-view.tsx 或 wiki-store.ts。

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlignCenter, RotateCcw, SlidersHorizontal, X } from "lucide-react"
import {
  computeChapterGoalProgress,
  type ChapterGoalProgress,
  type DailyNetWordRecord,
} from "@/lib/writing-net-words"
import {
  EDITOR_FONT_OPTIONS,
  EDITOR_TYPOGRAPHY_BOUNDS,
  EDITOR_TYPOGRAPHY_PRESETS,
  useEditorTypographyStore,
  type EditorFontFamily,
  type EditorTypographyPresetId,
} from "@/stores/editor-typography-store"

export interface PaperTypographyPopoverProps {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  dailyNetWords?: DailyNetWordRecord
  chapterGoal?: ChapterGoalProgress
  currentWords?: number
  targetChars?: number | null
  isImePaused?: boolean
  hideTrigger?: boolean
  className?: string
}

const EMPTY_DAILY_NET_WORDS: DailyNetWordRecord = {
  dateKey: "",
  typedAddedChars: 0,
  deletedChars: 0,
  pastedChars: 0,
  netWords: 0,
  updatedAt: 0,
}

function formatSignedWords(count: number): string {
  if (count > 0) return `+${count}`
  return String(count)
}

function TypographyRangeSlider({
  id,
  label,
  valueDisplay,
  value,
  min,
  max,
  step,
  testId,
  onChange,
}: {
  id: string
  label: string
  valueDisplay: string
  value: number
  min: number
  max: number
  step: number
  testId: string
  onChange: (next: number) => void
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <label htmlFor={id} className="text-muted-foreground">
          {label}
        </label>
        <span className="font-mono text-foreground">{valueDisplay}</span>
      </div>
      <input
        id={id}
        type="range"
        data-testid={testId}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="h-5 w-full cursor-pointer accent-primary"
      />
    </div>
  )
}

function TypographyPresetBar({
  activePresetId,
  onSelectPreset,
}: {
  activePresetId: EditorTypographyPresetId
  onSelectPreset: (id: Exclude<EditorTypographyPresetId, "custom">) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="space-y-1.5">
      <span className="block text-xs font-medium text-muted-foreground">
        {t("editor.paperTypography.presetsLabel", { defaultValue: "纸面预设" })}
      </span>
      <div className="grid grid-cols-2 gap-1.5">
        {EDITOR_TYPOGRAPHY_PRESETS.map((preset) => {
          const isActive = activePresetId === preset.id
          return (
            <button
              key={preset.id}
              type="button"
              data-testid={`paper-preset-${preset.id}`}
              aria-pressed={isActive}
              onClick={() => onSelectPreset(preset.id)}
              className={`rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors ${
                isActive
                  ? "border-primary bg-primary/10 font-medium text-primary"
                  : "border-border/80 bg-background text-foreground hover:bg-accent/50"
              }`}
            >
              {t(preset.labelKey, { defaultValue: preset.defaultLabel })}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function TypographyFontSelector({
  activeFont,
  onSelectFont,
}: {
  activeFont: EditorFontFamily
  onSelectFont: (font: EditorFontFamily) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="space-y-1.5">
      <span className="block text-xs font-medium text-muted-foreground">
        {t("editor.paperTypography.fontLabel", { defaultValue: "正文字体" })}
      </span>
      <div className="grid grid-cols-2 gap-1.5">
        {EDITOR_FONT_OPTIONS.map((opt) => {
          const isActive = activeFont === opt.id
          return (
            <button
              key={opt.id}
              type="button"
              data-testid={`paper-font-${opt.id}`}
              aria-pressed={isActive}
              onClick={() => onSelectFont(opt.id)}
              className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
                isActive
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border/80 bg-background text-foreground hover:bg-accent/50"
              }`}
            >
              {t(opt.labelKey, { defaultValue: opt.defaultLabel })}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function TypographyGoalCard({
  dailyNetWords,
  chapterGoal,
}: {
  dailyNetWords: DailyNetWordRecord
  chapterGoal: ChapterGoalProgress
}) {
  const { t } = useTranslation()
  const signedNet = formatSignedWords(dailyNetWords.netWords)
  return (
    <div
      data-testid="paper-typography-goal-card"
      className="space-y-2 rounded-lg border border-border/70 bg-muted/30 p-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-muted-foreground">
          {t("editor.paperTypography.dailyNetLabel", { defaultValue: "今日手打净增" })}
        </span>
        <span className="font-mono font-semibold text-foreground" data-testid="paper-popover-daily-net">
          {t("editor.paperTypography.charsCount", { count: signedNet, defaultValue: "{{count}} 字" })}
        </span>
      </div>
      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span>
          {t("editor.paperTypography.typedAdded", {
            added: dailyNetWords.typedAddedChars,
            deleted: dailyNetWords.deletedChars,
            defaultValue: "手打 +{{added}} / 删改 -{{deleted}}",
          })}
        </span>
        {dailyNetWords.pastedChars > 0 ? (
          <span>
            {t("editor.paperTypography.pastedExcluded", {
              pasted: dailyNetWords.pastedChars,
              defaultValue: "已剔除粘贴 {{pasted}}",
            })}
          </span>
        ) : null}
      </div>
      <div className="space-y-1 pt-1">
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-muted-foreground">
            {t("editor.paperTypography.chapterGoalLabel", { defaultValue: "本章目标进度" })}
          </span>
          <span className="font-mono text-foreground" data-testid="paper-popover-goal-ratio">
            {chapterGoal.currentWords} / {chapterGoal.targetChars} ({chapterGoal.percent}%)
          </span>
        </div>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-border/60">
          <div
            className="h-full rounded-full bg-primary transition-all"
            style={{ width: `${chapterGoal.percent}%` }}
          />
        </div>
        <p className="text-[11px] text-muted-foreground">
          {chapterGoal.reached
            ? t("editor.paperTypography.goalReached", {
                over: chapterGoal.overTargetWords,
                defaultValue: "已达成目标（超出 {{over}} 字）",
              })
            : t("editor.paperTypography.goalRemaining", {
                remaining: chapterGoal.remainingWords,
                defaultValue: "距本章目标还差 {{remaining}} 字",
              })}
        </p>
      </div>
    </div>
  )
}

function TypographySlidersGroup({ baseId }: { baseId: string }) {
  const { t } = useTranslation()
  const fontSizePx = useEditorTypographyStore((s) => s.fontSizePx)
  const lineHeight = useEditorTypographyStore((s) => s.lineHeight)
  const paragraphSpacingEm = useEditorTypographyStore((s) => s.paragraphSpacingEm)
  const firstLineIndentEm = useEditorTypographyStore((s) => s.firstLineIndentEm)
  const maxWidthPx = useEditorTypographyStore((s) => s.maxWidthPx)
  const setTypography = useEditorTypographyStore((s) => s.setTypography)

  return (
    <div className="space-y-2">
      <TypographyRangeSlider
        id={`${baseId}-font-size`}
        testId="paper-font-size-slider"
        label={t("editor.paperTypography.fontSize", { defaultValue: "字号（独立于界面缩放）" })}
        valueDisplay={`${fontSizePx}px`}
        value={fontSizePx}
        min={EDITOR_TYPOGRAPHY_BOUNDS.fontSizePx.min}
        max={EDITOR_TYPOGRAPHY_BOUNDS.fontSizePx.max}
        step={EDITOR_TYPOGRAPHY_BOUNDS.fontSizePx.step}
        onChange={(next) => setTypography({ fontSizePx: next })}
      />
      <TypographyRangeSlider
        id={`${baseId}-line-height`}
        testId="paper-line-height-slider"
        label={t("editor.paperTypography.lineHeight", { defaultValue: "行高" })}
        valueDisplay={lineHeight.toFixed(2)}
        value={lineHeight}
        min={EDITOR_TYPOGRAPHY_BOUNDS.lineHeight.min}
        max={EDITOR_TYPOGRAPHY_BOUNDS.lineHeight.max}
        step={EDITOR_TYPOGRAPHY_BOUNDS.lineHeight.step}
        onChange={(next) => setTypography({ lineHeight: next })}
      />
      <TypographyRangeSlider
        id={`${baseId}-paragraph-spacing`}
        testId="paper-paragraph-spacing-slider"
        label={t("editor.paperTypography.paragraphSpacing", { defaultValue: "段距" })}
        valueDisplay={`${paragraphSpacingEm.toFixed(1)}em`}
        value={paragraphSpacingEm}
        min={EDITOR_TYPOGRAPHY_BOUNDS.paragraphSpacingEm.min}
        max={EDITOR_TYPOGRAPHY_BOUNDS.paragraphSpacingEm.max}
        step={EDITOR_TYPOGRAPHY_BOUNDS.paragraphSpacingEm.step}
        onChange={(next) => setTypography({ paragraphSpacingEm: next })}
      />
      <TypographyRangeSlider
        id={`${baseId}-first-line-indent`}
        testId="paper-first-line-indent-slider"
        label={t("editor.paperTypography.firstLineIndent", { defaultValue: "首行缩进" })}
        valueDisplay={`${firstLineIndentEm.toFixed(1)}em`}
        value={firstLineIndentEm}
        min={EDITOR_TYPOGRAPHY_BOUNDS.firstLineIndentEm.min}
        max={EDITOR_TYPOGRAPHY_BOUNDS.firstLineIndentEm.max}
        step={EDITOR_TYPOGRAPHY_BOUNDS.firstLineIndentEm.step}
        onChange={(next) => setTypography({ firstLineIndentEm: next })}
      />
      <TypographyRangeSlider
        id={`${baseId}-max-width`}
        testId="paper-max-width-slider"
        label={t("editor.paperTypography.maxWidth", { defaultValue: "版心宽度" })}
        valueDisplay={`${maxWidthPx}px`}
        value={maxWidthPx}
        min={EDITOR_TYPOGRAPHY_BOUNDS.maxWidthPx.min}
        max={EDITOR_TYPOGRAPHY_BOUNDS.maxWidthPx.max}
        step={EDITOR_TYPOGRAPHY_BOUNDS.maxWidthPx.step}
        onChange={(next) => setTypography({ maxWidthPx: next })}
      />
    </div>
  )
}

function TypewriterModeToggle({ isImePaused }: { isImePaused: boolean }) {
  const { t } = useTranslation()
  const typewriterMode = useEditorTypographyStore((s) => s.typewriterMode)
  const setTypewriterMode = useEditorTypographyStore((s) => s.setTypewriterMode)

  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 px-2.5 py-2">
      <div className="space-y-0.5">
        <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <AlignCenter className="h-3.5 w-3.5 text-primary" />
          <span>{t("editor.paperTypography.typewriterMode", { defaultValue: "打字机居中滚屏" })}</span>
        </div>
        <p className="text-[11px] text-muted-foreground" data-testid="paper-typewriter-status-hint">
          {isImePaused
            ? t("editor.paperTypography.typewriterImePaused", { defaultValue: "中文输入法组合中，已自动暂停滚动" })
            : t("editor.paperTypography.typewriterHint", { defaultValue: "光标行保持视野居中，中文输入法防跳动" })}
        </p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={typewriterMode}
        data-testid="paper-typewriter-toggle"
        onClick={() => setTypewriterMode(!typewriterMode)}
        className={`inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
          typewriterMode ? "border-primary bg-primary justify-end" : "border-border bg-muted justify-start"
        }`}
      >
        <span className="mx-0.5 h-3.5 w-3.5 rounded-full bg-background shadow-sm" />
      </button>
    </div>
  )
}

function TypographyPopoverControls({
  baseId,
  dailyNetWords,
  chapterGoal,
  isImePaused,
  onClose,
}: {
  baseId: string
  dailyNetWords: DailyNetWordRecord
  chapterGoal: ChapterGoalProgress
  isImePaused: boolean
  onClose: () => void
}) {
  const { t } = useTranslation()
  const fontFamily = useEditorTypographyStore((s) => s.fontFamily)
  const presetId = useEditorTypographyStore((s) => s.presetId)
  const setTypography = useEditorTypographyStore((s) => s.setTypography)
  const applyPreset = useEditorTypographyStore((s) => s.applyPreset)
  const resetTypography = useEditorTypographyStore((s) => s.resetTypography)

  return (
    <div
      role="dialog"
      aria-label={t("editor.paperTypography.title", { defaultValue: "纸面排版与码字进度" })}
      data-testid="paper-typography-popover"
      className="z-30 w-80 space-y-3 rounded-xl border border-border/80 bg-popover p-3.5 text-popover-foreground shadow-lg"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">
          {t("editor.paperTypography.title", { defaultValue: "纸面排版" })}
        </h3>
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="paper-typography-reset"
            onClick={resetTypography}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            title={t("editor.paperTypography.reset", { defaultValue: "重置默认" })}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {t("editor.paperTypography.reset", { defaultValue: "重置" })}
          </button>
          <button
            type="button"
            aria-label={t("common.close", { defaultValue: "关闭" })}
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <TypographyPresetBar activePresetId={presetId} onSelectPreset={applyPreset} />
      <TypographyFontSelector
        activeFont={fontFamily}
        onSelectFont={(font) => setTypography({ fontFamily: font })}
      />
      <TypographySlidersGroup baseId={baseId} />
      <TypewriterModeToggle isImePaused={isImePaused} />
      <TypographyGoalCard dailyNetWords={dailyNetWords} chapterGoal={chapterGoal} />
    </div>
  )
}

export function PaperTypographyPopover({
  open: controlledOpen,
  onOpenChange,
  dailyNetWords = EMPTY_DAILY_NET_WORDS,
  chapterGoal: providedChapterGoal,
  currentWords = 0,
  targetChars,
  isImePaused = false,
  hideTrigger = false,
  className = "",
}: PaperTypographyPopoverProps) {
  const { t } = useTranslation()
  const baseId = useId()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const isOpen = controlledOpen ?? uncontrolledOpen

  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) {
        setUncontrolledOpen(next)
      }
      onOpenChange?.(next)
    },
    [controlledOpen, onOpenChange],
  )

  const chapterGoal = useMemo(
    () => providedChapterGoal ?? computeChapterGoalProgress(currentWords, targetChars),
    [currentWords, providedChapterGoal, targetChars],
  )

  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false)
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [isOpen, setOpen])

  const signedNet = formatSignedWords(dailyNetWords.netWords)

  return (
    <div ref={containerRef} className={`relative inline-flex items-center gap-2 ${className}`}>
      {!hideTrigger ? (
        <div
          data-testid="paper-typography-status-capsule"
          className="inline-flex items-center gap-2 rounded-full border border-border/70 bg-background/90 px-2.5 py-1 text-xs text-muted-foreground"
        >
          <span
            data-testid="writing-daily-net-words"
            title={
              dailyNetWords.pastedChars > 0
                ? t("editor.paperTypography.pastedTooltip", {
                    pasted: dailyNetWords.pastedChars,
                    defaultValue: "已剔除剪贴板粘贴 {{pasted}} 字",
                  })
                : undefined
            }
          >
            {t("editor.paperTypography.capsuleDailyNet", {
              count: signedNet,
              defaultValue: "今日净增 {{count}}",
            })}
          </span>
          <span className="text-border">|</span>
          <span data-testid="writing-chapter-goal-progress" className="font-mono">
            {chapterGoal.currentWords}/{chapterGoal.targetChars} ({chapterGoal.percent}%)
          </span>
          <button
            type="button"
            data-testid="paper-typography-trigger"
            aria-expanded={isOpen}
            onClick={() => setOpen(!isOpen)}
            className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-foreground transition-colors hover:bg-accent"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>{t("editor.paperTypography.triggerLabel", { defaultValue: "排版" })}</span>
          </button>
        </div>
      ) : null}

      {isOpen ? (
        <div className={hideTrigger ? "" : "absolute right-0 bottom-full mb-2"}>
          <TypographyPopoverControls
            baseId={baseId}
            dailyNetWords={dailyNetWords}
            chapterGoal={chapterGoal}
            isImePaused={isImePaused}
            onClose={() => setOpen(false)}
          />
        </div>
      ) : null}
    </div>
  )
}

export default PaperTypographyPopover
