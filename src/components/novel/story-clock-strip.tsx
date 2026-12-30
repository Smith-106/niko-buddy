// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * story-clock-strip.tsx — 故事内只读时钟与双时间轴保护折叠条（Issue #174.1 + #174.2）。
 *
 * 独立 React.lazy 只读组件，挂载于 `state-ledger-view.tsx` 顶部折叠区（由 TASK-040 统一接线）：
 * - 展示当前历法日期、季节气候约束、临期约定倒计时、只读角色年龄与当前章 `timelineMode` 保护徽章；
 * - 零写盘、零 LLM、零静态导入 `src/lib/novel/canon/**`，未配置历法的旧项目 100% 优雅降级。
 */

import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, Calendar, ChevronDown, ChevronRight, Clock, ShieldCheck, Sun } from "lucide-react"

import { logger, toErrorMessage } from "@/lib/utils"
import type { StoryCalendarConfig, TimelineFile } from "@/lib/novel/memory"
import {
  deriveStoryClockSummary,
  parseChapterTimelineMeta,
  shouldBlockMainlineHeadWrite,
  type DeriveStoryClockInput,
  type StoryCharacterAgeInput,
  type StoryClockSummary,
  type StoryCountdownItem,
  type StoryDeadlineInput,
  type StoryTimelineMode,
} from "@/lib/novel/planning"

export interface StoryClockStripProps {
  /** 项目根路径（传入且未注入 timelineFile 时按需只读加载 `.novel/timeline.json`）。 */
  readonly projectPath?: string
  /** 当前关注章号（默认 1）。 */
  readonly currentChapter?: number
  /** 当前章 frontmatter 对象或 Markdown 原文（可选）。 */
  readonly chapterFrontmatter?: Readonly<Record<string, unknown>> | string | null
  /** 显式指定当前章 timelineMode（优先级高于 frontmatter）。 */
  readonly timelineMode?: StoryTimelineMode
  /** 显式指定故事天数偏移（优先级高于 frontmatter）。 */
  readonly storyDayOffset?: number
  /** 已加载的 `.novel/timeline.json` 数据（传入时不触发磁盘读取）。 */
  readonly timelineFile?: TimelineFile | null
  /** 可选直接注入历法配置（优先级高于 timelineFile.calendar）。 */
  readonly calendar?: StoryCalendarConfig | null
  /** 可选章节季节锚点。 */
  readonly seasonAnchors?: DeriveStoryClockInput["seasonAnchors"]
  /** 可选当前故事年/天。 */
  readonly currentStoryYear?: number
  readonly currentStoryDay?: number
  /** 可选只读角色年龄推演输入。 */
  readonly characterAges?: readonly StoryCharacterAgeInput[]
  /** 可选显式临期约定列表。 */
  readonly deadlines?: readonly StoryDeadlineInput[]
  /** 默认展开态（默认 false，保持折叠条紧凑）。 */
  readonly defaultExpanded?: boolean
  /** 宿主或测试注入的 timeline 只读加载器。 */
  readonly timelineLoader?: (projectPath: string) => Promise<TimelineFile | null>
}

async function loadTimelineReadOnly(projectPath: string): Promise<TimelineFile | null> {
  const memoryModule = await import("@/lib/novel/memory")
  return memoryModule.loadTimeline(projectPath)
}

function formatCountdownRemaining(
  item: StoryCountdownItem,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const unitLabel = item.unit === "days"
    ? t("visualStudio.storyClock.unitDays", { defaultValue: "天" })
    : t("visualStudio.storyClock.unitChapters", { defaultValue: "章" })
  if (item.remainingValue < 0) {
    return t("visualStudio.storyClock.overdueBy", {
      count: Math.abs(item.remainingValue),
      unit: unitLabel,
      defaultValue: `已逾期 ${Math.abs(item.remainingValue)} ${unitLabel}`,
    })
  }
  if (item.remainingValue === 0) {
    return t("visualStudio.storyClock.dueNow", { defaultValue: "就在本章/当日" })
  }
  return t("visualStudio.storyClock.remainingBy", {
    count: item.remainingValue,
    unit: unitLabel,
    defaultValue: `还剩 ${item.remainingValue} ${unitLabel}`,
  })
}

function countdownBadgeClass(urgency: StoryCountdownItem["urgency"]): string {
  if (urgency === "overdue") return "bg-destructive/15 text-destructive"
  if (urgency === "due_now" || urgency === "imminent") return "bg-warning/15 text-warning-foreground"
  return "bg-muted text-muted-foreground"
}

function StoryClockModeBadge({
  mode,
  isHeadProtected,
}: {
  readonly mode: StoryTimelineMode
  readonly isHeadProtected: boolean
}) {
  const { t } = useTranslation()
  const modeLabelMap: Readonly<Record<StoryTimelineMode, string>> = {
    mainline: t("visualStudio.storyClock.modeMainline", { defaultValue: "主线时间轴" }),
    flashback: t("visualStudio.storyClock.modeFlashback", { defaultValue: "回忆闪回" }),
    interlude: t("visualStudio.storyClock.modeInterlude", { defaultValue: "插叙过场" }),
    sidestory: t("visualStudio.storyClock.modeSidestory", { defaultValue: "番外支线" }),
  }
  const badgeClass = isHeadProtected
    ? "bg-warning/15 text-warning-foreground border-warning/30"
    : mode === "interlude"
      ? "bg-info/15 text-info border-info/30"
      : "bg-muted/60 text-muted-foreground border-border/60"

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <span
        data-testid="story-clock-mode-badge"
        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${badgeClass}`}
      >
        {isHeadProtected && <ShieldCheck className="h-3 w-3 shrink-0" aria-hidden="true" />}
        <span>{modeLabelMap[mode]}</span>
      </span>
      {isHeadProtected && (
        <span
          data-testid="story-clock-head-guard-badge"
          className="inline-flex items-center rounded-full bg-warning/15 px-2 py-0.5 text-[10px] font-medium text-warning-foreground"
        >
          {t("visualStudio.storyClock.headGuardActive", { defaultValue: "已隔离 · 不覆写主线头态" })}
        </span>
      )}
    </span>
  )
}

function StoryClockDetails({
  summary,
  isHeadProtected,
  loadError,
}: {
  readonly summary: StoryClockSummary
  readonly isHeadProtected: boolean
  readonly loadError: string | null
}) {
  const { t } = useTranslation()
  return (
    <div data-testid="story-clock-details" className="mt-2.5 space-y-2.5 border-t border-border/60 pt-2.5 text-xs">
      {isHeadProtected && (
        <div
          data-testid="story-clock-protection-notice"
          className="flex items-start gap-2 rounded-md border border-warning/35 bg-warning/10 px-2.5 py-2 text-warning-foreground"
        >
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>
            {t("visualStudio.storyClock.protectionNotice", {
              defaultValue:
                "当前章处于回忆/番外时间轴：历史切片快照仍会保留，但已自动阻断覆写主线角色 head 状态。",
            })}
          </span>
        </div>
      )}

      {!summary.hasCalendarConfig && (
        <p data-testid="story-clock-legacy-fallback" className="text-[11px] text-muted-foreground">
          {t("visualStudio.storyClock.legacyFallback", {
            defaultValue: "尚未在 .novel/timeline.json 配置自定义历法，已按章节序与主线模式无损降级展示。",
          })}
        </p>
      )}

      {loadError && (
        <div
          role="status"
          data-testid="story-clock-error"
          className="flex items-center gap-1.5 rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-[11px] text-destructive"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>
            {t("visualStudio.storyClock.loadError", {
              error: loadError,
              defaultValue: `时间线只读加载失败（已降级展示）：${loadError}`,
            })}
          </span>
        </div>
      )}

      {summary.climateHint && (
        <div data-testid="story-clock-climate" className="flex items-center gap-1.5 text-foreground">
          <Sun className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span>{summary.climateHint}</span>
        </div>
      )}

      <div data-testid="story-clock-countdowns" className="space-y-1">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground">
          <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{t("visualStudio.storyClock.countdownHeading", { defaultValue: "临期约定倒计时（只读）" })}</span>
        </div>
        {summary.countdowns.length === 0 ? (
          <p data-testid="story-clock-countdowns-empty" className="text-[11px] text-muted-foreground">
            {t("visualStudio.storyClock.countdownEmpty", { defaultValue: "当前暂无临期约定或关键节点倒计时。" })}
          </p>
        ) : (
          <ul className="space-y-1">
            {summary.countdowns.map((item) => (
              <li
                key={item.id}
                data-testid={`story-clock-countdown-${item.id}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/50 bg-background/70 px-2.5 py-1.5"
              >
                <span className="font-medium text-foreground">
                  {item.title}
                  {item.targetDateLabel && (
                    <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">
                      ({item.targetDateLabel})
                    </span>
                  )}
                </span>
                <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium tabular-nums ${countdownBadgeClass(item.urgency)}`}>
                  {formatCountdownRemaining(item, t)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {summary.derivedAges.length > 0 && (
        <div data-testid="story-clock-ages" className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="font-semibold text-muted-foreground">
            {t("visualStudio.storyClock.derivedAgesLabel", { defaultValue: "派生年龄：" })}
          </span>
          {summary.derivedAges.map((item) => (
            <span
              key={item.characterName}
              className="rounded-full border border-border/60 bg-background px-2 py-0.5 tabular-nums text-foreground"
            >
              {`${item.characterName} ${item.age}岁`}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

function useReadOnlyTimeline(
  projectPath: string | undefined,
  timelineFile: TimelineFile | null | undefined,
  timelineLoader: ((projectPath: string) => Promise<TimelineFile | null>) | undefined,
): { readonly loadedTimeline: TimelineFile | null; readonly loadError: string | null } {
  const [loadedTimeline, setLoadedTimeline] = useState<TimelineFile | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    if (timelineFile !== undefined || !projectPath) {
      setLoadedTimeline(null)
      setLoadError(null)
      return
    }
    let cancelled = false
    const loader = timelineLoader ?? loadTimelineReadOnly
    loader(projectPath)
      .then((file) => {
        if (!cancelled) {
          setLoadedTimeline(file)
          setLoadError(null)
        }
      })
      .catch((err) => {
        const message = toErrorMessage(err)
        logger.warn("StoryClockStrip", "loadTimeline failed, falling back to legacy mode", {
          projectPath,
          error: message,
        })
        if (!cancelled) {
          setLoadedTimeline(null)
          setLoadError(message)
        }
      })
    return () => {
      cancelled = true
    }
  }, [projectPath, timelineFile, timelineLoader])

  return { loadedTimeline, loadError }
}

function StoryClockHeaderBar({
  summary,
  effectiveMode,
  isHeadProtected,
  expanded,
  onToggle,
}: {
  readonly summary: StoryClockSummary
  readonly effectiveMode: StoryTimelineMode
  readonly isHeadProtected: boolean
  readonly expanded: boolean
  readonly onToggle: () => void
}) {
  const { t } = useTranslation()
  const leadCountdown = summary.countdowns[0]
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <button
        type="button"
        data-testid="story-clock-toggle"
        aria-expanded={expanded}
        onClick={onToggle}
        className="inline-flex flex-wrap items-center gap-2 text-left text-xs text-foreground hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
        <Calendar className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
        <span data-testid="story-clock-date" className="font-semibold">
          {summary.eraLabel ? `${summary.eraLabel} · ${summary.calendarDateLabel}` : summary.calendarDateLabel}
        </span>
        {summary.seasonLabel && (
          <span
            data-testid="story-clock-season"
            className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary"
          >
            {summary.seasonLabel}
          </span>
        )}
        {summary.meta.storyDayOffset !== undefined && (
          <span
            data-testid="story-clock-day-offset"
            className="rounded-full bg-muted px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground"
          >
            {summary.meta.storyDayOffset >= 0
              ? `+${summary.meta.storyDayOffset}天`
              : `${summary.meta.storyDayOffset}天`}
          </span>
        )}
      </button>

      <div className="flex flex-wrap items-center gap-2">
        {leadCountdown && (
          <span
            data-testid="story-clock-countdown-pill"
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${countdownBadgeClass(leadCountdown.urgency)}`}
          >
            <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{`${leadCountdown.title} · ${formatCountdownRemaining(leadCountdown, t)}`}</span>
          </span>
        )}
        <StoryClockModeBadge mode={effectiveMode} isHeadProtected={isHeadProtected} />
      </div>
    </div>
  )
}

export function StoryClockStrip({
  projectPath,
  currentChapter = 1,
  chapterFrontmatter,
  timelineMode,
  storyDayOffset,
  timelineFile,
  calendar,
  seasonAnchors,
  currentStoryYear,
  currentStoryDay,
  characterAges,
  deadlines,
  defaultExpanded = false,
  timelineLoader,
}: StoryClockStripProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(defaultExpanded)
  const { loadedTimeline, loadError } = useReadOnlyTimeline(projectPath, timelineFile, timelineLoader)

  const parsedMeta = useMemo(
    () => parseChapterTimelineMeta(chapterFrontmatter),
    [chapterFrontmatter],
  )
  const effectiveMode: StoryTimelineMode = timelineMode ?? parsedMeta.timelineMode
  const isHeadProtected = shouldBlockMainlineHeadWrite(effectiveMode)

  const summary = useMemo(
    () =>
      deriveStoryClockSummary({
        currentChapter,
        chapterFrontmatter,
        timelineMode: effectiveMode,
        storyDayOffset,
        timelineFile: timelineFile !== undefined ? timelineFile : loadedTimeline,
        calendar,
        seasonAnchors,
        currentStoryYear,
        currentStoryDay,
        characterAges,
        deadlines,
      }),
    [
      currentChapter,
      chapterFrontmatter,
      effectiveMode,
      storyDayOffset,
      timelineFile,
      loadedTimeline,
      calendar,
      seasonAnchors,
      currentStoryYear,
      currentStoryDay,
      characterAges,
      deadlines,
    ],
  )

  return (
    <section
      data-testid="story-clock-strip"
      aria-label={t("visualStudio.storyClock.stripAria", { defaultValue: "故事内时钟与时间轴保护条" })}
      className="editorial-paper-sheet px-3 py-2"
    >
      <StoryClockHeaderBar
        summary={summary}
        effectiveMode={effectiveMode}
        isHeadProtected={isHeadProtected}
        expanded={expanded}
        onToggle={() => setExpanded((prev) => !prev)}
      />

      {expanded && (
        <StoryClockDetails
          summary={summary}
          isHeadProtected={isHeadProtected}
          loadError={loadError}
        />
      )}
    </section>
  )
}
