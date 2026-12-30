// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * proofread-panel.tsx — 独立 React.lazy 离线中文校对与 `[待补]` 跳表面板（Issue #198.1）。
 *
 * 严格约束：
 *   1. 只读诊断：绝不在挂载、切换词包或异步扫描完成时自动改写正文，也不提供静默批量替换；
 *   2. 仅当用户显式点击某条建议的「替换此项」按钮时，才调用 `onReplaceRange` 替换对应选区；
 *   3. 零静态导入 `src/lib/novel/canon/**` 与 `pinyin-pro`；仅在面板打开且存在正典名录时按需动态 `import("pinyin-pro")` 复用既有 `pinyin-vendor` chunk。
 */

import { useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  AlertTriangle,
  Bookmark,
  CheckCircle2,
  LocateFixed,
  Replace,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react"
import {
  ERA_FORBIDDEN_WORD_PACKS,
  detectHomophoneCanonTypos,
  runOfflineZhProofread,
  scanPlaceholderJumpTable,
  type EraPackId,
  type PinyinResolver,
  type PlaceholderJumpEntry,
  type ProofreadIssue,
  type ProofreadRuleCategory,
} from "@/lib/novel/review"
import { logger, toErrorMessage } from "@/lib/utils"

export interface ProofreadReplacePayload {
  readonly start: number
  readonly end: number
  readonly originalText: string
  readonly replacement: string
  readonly issue: ProofreadIssue
}

export interface ProofreadPanelProps {
  readonly open?: boolean
  readonly text: string
  readonly chapterTitle?: string
  readonly defaultEraPack?: EraPackId
  readonly canonNames?: readonly string[]
  readonly loadCanonNames?: () => Promise<readonly string[]>
  /** 可选注入拼音函数（测试或外部复用）；缺省时按需动态 `import("pinyin-pro")` */
  readonly pinyinResolver?: PinyinResolver
  readonly onJumpToRange?: (start: number, end: number) => void
  readonly onReplaceRange?: (payload: ProofreadReplacePayload) => void
  readonly onClose?: () => void
  readonly className?: string
}

type ProofreadFilterTab = "all" | "placeholders" | ProofreadRuleCategory

type PinyinLoadState = "idle" | "loading" | "ready" | "error"

const CATEGORY_LABELS: Readonly<Record<ProofreadRuleCategory, { key: string; fallback: string }>> = {
  placeholder: { key: "editor.proofread.category.placeholder", fallback: "待补占位" },
  homophone_canon: { key: "editor.proofread.category.homophone", fallback: "正典同音" },
  punctuation: { key: "editor.proofread.category.punctuation", fallback: "标点配对" },
  de_di_de: { key: "editor.proofread.category.deDiDe", fallback: "的得地" },
  repeated_char: { key: "editor.proofread.category.repeatedChar", fallback: "叠字误敲" },
  era_forbidden: { key: "editor.proofread.category.eraForbidden", fallback: "时代禁词" },
}

const FILTER_ORDER: readonly ProofreadFilterTab[] = [
  "all",
  "placeholders",
  "homophone_canon",
  "punctuation",
  "de_di_de",
  "repeated_char",
  "era_forbidden",
]

async function loadDynamicPinyinResolver(): Promise<PinyinResolver> {
  const mod = await import("pinyin-pro")
  return (segment: string): string[] =>
    mod.pinyin(segment, { toneType: "none", type: "array" })
}

function PlaceholderBlockerBanner({
  placeholders,
  onShowPlaceholders,
}: {
  readonly placeholders: readonly PlaceholderJumpEntry[]
  readonly onShowPlaceholders: () => void
}) {
  const { t } = useTranslation()
  if (placeholders.length === 0) return null

  return (
    <div
      role="alert"
      data-testid="proofread-placeholder-blocker"
      className="flex items-start justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <div className="space-y-0.5">
          <div className="font-semibold">
            {t("editor.proofread.placeholderBlockerTitle", {
              count: placeholders.length,
              defaultValue: "发现 {{count}} 处未完稿占位符（导出前需清零）",
            })}
          </div>
          <p className="text-[11px] opacity-90">
            {t("editor.proofread.placeholderBlockerHint", {
              defaultValue: "请点击下方跳表逐一补全 [待补] / [TK] / TODO 标记，再执行正式导出。",
            })}
          </p>
        </div>
      </div>
      <button
        type="button"
        data-testid="proofread-jump-placeholders-tab"
        onClick={onShowPlaceholders}
        className="shrink-0 rounded-md border border-destructive/40 bg-background/80 px-2 py-1 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive/15"
      >
        {t("editor.proofread.viewJumpTable", { defaultValue: "查看跳表" })}
      </button>
    </div>
  )
}

function PlaceholderJumpList({
  placeholders,
  onJumpToRange,
}: {
  readonly placeholders: readonly PlaceholderJumpEntry[]
  readonly onJumpToRange?: (start: number, end: number) => void
}) {
  const { t } = useTranslation()
  if (placeholders.length === 0) {
    return (
      <div
        data-testid="proofread-placeholders-empty"
        className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-4 text-xs text-muted-foreground"
      >
        <CheckCircle2 className="h-4 w-4 text-primary" aria-hidden="true" />
        <span>
          {t("editor.proofread.noPlaceholders", {
            defaultValue: "未检测到 [待补] / [TK] / TODO 占位符，可安全导出。",
          })}
        </span>
      </div>
    )
  }

  return (
    <ul className="space-y-2" data-testid="proofread-placeholder-list">
      {placeholders.map((entry) => (
        <li
          key={entry.id}
          data-testid="proofread-placeholder-item"
          className="rounded-lg border border-border/75 bg-card p-2.5 text-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <Bookmark className="h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />
              <span className="truncate font-mono font-semibold text-foreground">{entry.marker}</span>
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                L{entry.line}:{entry.column}
              </span>
            </div>
            <button
              type="button"
              data-testid="proofread-placeholder-jump"
              onClick={() => onJumpToRange?.(entry.start, entry.end)}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
            >
              <LocateFixed className="h-3 w-3" aria-hidden="true" />
              {t("editor.proofread.locate", { defaultValue: "定位" })}
            </button>
          </div>
          {entry.note ? (
            <p className="mt-1 text-[11px] text-muted-foreground">{entry.note}</p>
          ) : null}
          <p className="mt-1 truncate rounded bg-muted/40 px-2 py-1 font-mono text-[11px] text-muted-foreground">
            {entry.excerpt}
          </p>
        </li>
      ))}
    </ul>
  )
}

function ProofreadIssueCard({
  issue,
  onJumpToRange,
  onReplaceRange,
}: {
  readonly issue: ProofreadIssue
  readonly onJumpToRange?: (start: number, end: number) => void
  readonly onReplaceRange?: (payload: ProofreadReplacePayload) => void
}) {
  const { t } = useTranslation()
  const categoryMeta = CATEGORY_LABELS[issue.category]
  const canReplace = Boolean(issue.replaceable && issue.suggestion !== undefined && onReplaceRange)

  return (
    <li
      data-testid="proofread-issue-item"
      data-category={issue.category}
      data-rule-code={issue.ruleCode}
      className="space-y-1.5 rounded-lg border border-border/75 bg-card p-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-secondary-foreground">
            {t(categoryMeta.key, { defaultValue: categoryMeta.fallback })}
          </span>
          <span className="font-mono text-[10px] text-muted-foreground">
            L{issue.line}:{issue.column}
          </span>
          <span className="font-mono font-semibold text-foreground">「{issue.matchedText}」</span>
          {issue.suggestion !== undefined ? (
            <span className="font-mono font-semibold text-primary">→ 「{issue.suggestion}」</span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="proofread-locate-btn"
            onClick={() => onJumpToRange?.(issue.start, issue.end)}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-[11px] text-foreground transition-colors hover:bg-accent"
          >
            <LocateFixed className="h-3 w-3" aria-hidden="true" />
            {t("editor.proofread.locate", { defaultValue: "定位" })}
          </button>
          {issue.replaceable && issue.suggestion !== undefined ? (
            <button
              type="button"
              data-testid="proofread-apply-single"
              disabled={!canReplace}
              onClick={() => {
                if (!onReplaceRange || issue.suggestion === undefined) return
                onReplaceRange({
                  start: issue.start,
                  end: issue.end,
                  originalText: issue.matchedText,
                  replacement: issue.suggestion,
                  issue,
                })
              }}
              className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2 py-1 text-[11px] font-medium text-primary transition-colors hover:bg-primary/20 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Replace className="h-3 w-3" aria-hidden="true" />
              {t("editor.proofread.replaceSingle", { defaultValue: "替换此项" })}
            </button>
          ) : null}
        </div>
      </div>

      <p className="text-[11px] leading-relaxed text-muted-foreground">{issue.message}</p>
      <p className="truncate rounded bg-muted/40 px-2 py-1 font-mono text-[11px] text-muted-foreground">
        {issue.excerpt}
      </p>
    </li>
  )
}

function getFilterTabLabel(
  tab: ProofreadFilterTab,
  t: (key: string, opts?: { defaultValue: string }) => string,
): string {
  if (tab === "all") return t("editor.proofread.filter.all", { defaultValue: "全部" })
  if (tab === "placeholders") {
    return t("editor.proofread.filter.placeholders", { defaultValue: "待补跳表" })
  }
  const meta = CATEGORY_LABELS[tab]
  return t(meta.key, { defaultValue: meta.fallback })
}

function formatCanonStatusText(
  canonCount: number,
  pinyinState: PinyinLoadState,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (canonCount === 0) {
    return t("editor.proofread.canonEmpty", { defaultValue: "未传入正典名录" })
  }
  if (pinyinState === "loading") {
    return t("editor.proofread.pinyinLoading", { defaultValue: "正在按需加载拼音词库…" })
  }
  if (pinyinState === "error") {
    return t("editor.proofread.pinyinFallback", {
      defaultValue: "拼音词库加载失败（仅启用编辑距离纠错）",
    })
  }
  return t("editor.proofread.canonReady", {
    count: canonCount,
    defaultValue: "已接入 {{count}} 条正典名录同音校对",
  })
}

function ProofreadPanelHeader({
  chapterTitle,
  durationMs,
  onClose,
}: {
  readonly chapterTitle?: string
  readonly durationMs: number
  readonly onClose?: () => void
}) {
  const { t } = useTranslation()
  return (
    <header className="flex items-start justify-between gap-2">
      <div className="min-w-0 space-y-0.5">
        <div className="flex items-center gap-1.5">
          <Sparkles className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <h2 className="truncate text-sm font-semibold text-foreground">
            {t("editor.proofread.title", { defaultValue: "离线中文校对" })}
          </h2>
          <span
            data-testid="proofread-duration-badge"
            className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
          >
            {t("editor.proofread.offlineBadge", {
              ms: durationMs,
              defaultValue: "零 LLM · {{ms}}ms",
            })}
          </span>
        </div>
        {chapterTitle ? (
          <p className="truncate text-[11px] text-muted-foreground">{chapterTitle}</p>
        ) : null}
      </div>
      {onClose ? (
        <button
          type="button"
          data-testid="proofread-close-btn"
          aria-label={t("common.close", { defaultValue: "关闭" })}
          onClick={onClose}
          className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      ) : null}
    </header>
  )
}

function ProofreadToolbar({
  eraPack,
  onEraPackChange,
  canonCount,
  pinyinState,
  activeTab,
  tabCounts,
  onSelectTab,
}: {
  readonly eraPack: EraPackId
  readonly onEraPackChange: (next: EraPackId) => void
  readonly canonCount: number
  readonly pinyinState: PinyinLoadState
  readonly activeTab: ProofreadFilterTab
  readonly tabCounts: Readonly<Record<ProofreadFilterTab, number>>
  readonly onSelectTab: (tab: ProofreadFilterTab) => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/25 px-2.5 py-2 text-xs">
        <label className="flex items-center gap-2">
          <span className="text-muted-foreground">
            {t("editor.proofread.eraPackLabel", { defaultValue: "时代禁词包" })}
          </span>
          <select
            data-testid="proofread-era-select"
            value={eraPack}
            onChange={(e) => onEraPackChange(e.target.value as EraPackId)}
            className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
          >
            {ERA_FORBIDDEN_WORD_PACKS.map((pack) => (
              <option key={pack.id} value={pack.id}>
                {t(pack.labelKey, { defaultValue: pack.defaultLabel })}
              </option>
            ))}
          </select>
        </label>
        <span data-testid="proofread-pinyin-status" className="text-[11px] text-muted-foreground">
          {formatCanonStatusText(canonCount, pinyinState, t)}
        </span>
      </div>

      <div className="flex flex-wrap gap-1" role="tablist">
        {FILTER_ORDER.map((tab) => {
          const isActive = activeTab === tab
          return (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={isActive}
              data-testid={`proofread-tab-${tab}`}
              onClick={() => onSelectTab(tab)}
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
                isActive
                  ? "border-primary bg-primary/10 font-medium text-primary"
                  : "border-border/80 bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              <span>{getFilterTabLabel(tab, t)}</span>
              <span className="font-mono text-[10px]">{tabCounts[tab]}</span>
            </button>
          )
        })}
      </div>
    </>
  )
}

function ProofreadResultBody({
  activeTab,
  placeholders,
  visibleIssues,
  onJumpToRange,
  onReplaceRange,
}: {
  readonly activeTab: ProofreadFilterTab
  readonly placeholders: readonly PlaceholderJumpEntry[]
  readonly visibleIssues: readonly ProofreadIssue[]
  readonly onJumpToRange?: (start: number, end: number) => void
  readonly onReplaceRange?: (payload: ProofreadReplacePayload) => void
}) {
  const { t } = useTranslation()
  if (activeTab === "placeholders") {
    return <PlaceholderJumpList placeholders={placeholders} onJumpToRange={onJumpToRange} />
  }
  if (visibleIssues.length === 0) {
    return (
      <div
        data-testid="proofread-issues-empty"
        className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-4 text-xs text-muted-foreground"
      >
        <CheckCircle2 className="h-4 w-4 text-primary" aria-hidden="true" />
        <span>
          {t("editor.proofread.noIssues", {
            defaultValue: "当前筛选下未发现可疑问题。",
          })}
        </span>
      </div>
    )
  }
  return (
    <ul className="space-y-2" data-testid="proofread-issue-list">
      {visibleIssues.map((issue) => (
        <ProofreadIssueCard
          key={issue.id}
          issue={issue}
          onJumpToRange={onJumpToRange}
          onReplaceRange={onReplaceRange}
        />
      ))}
    </ul>
  )
}

function toPlaceholderIssues(placeholders: readonly PlaceholderJumpEntry[]): ProofreadIssue[] {
  return placeholders.map((entry) => ({
    id: entry.id,
    category: "placeholder",
    severity: "error",
    start: entry.start,
    end: entry.end,
    line: entry.line,
    column: entry.column,
    matchedText: entry.marker,
    message: entry.note
      ? `存在未完稿占位符「${entry.marker}」（${entry.note}），建议补全后再导出`
      : `存在未完稿占位符「${entry.marker}」，建议补全后再导出`,
    excerpt: entry.excerpt,
    ruleCode: "PLACEHOLDER_UNRESOLVED",
    replaceable: false,
  }))
}

function useCanonAndPinyinLoader(
  open: boolean,
  canonNames?: readonly string[],
  loadCanonNames?: () => Promise<readonly string[]>,
  pinyinResolver?: PinyinResolver,
) {
  const [loadedCanonNames, setLoadedCanonNames] = useState<readonly string[]>([])
  const [dynamicPinyinFn, setDynamicPinyinFn] = useState<PinyinResolver | undefined>(pinyinResolver)
  const [pinyinState, setPinyinState] = useState<PinyinLoadState>(pinyinResolver ? "ready" : "idle")

  useEffect(() => {
    if (pinyinResolver) {
      setDynamicPinyinFn(() => pinyinResolver)
      setPinyinState("ready")
    }
  }, [pinyinResolver])

  useEffect(() => {
    if (!open || canonNames || !loadCanonNames) return
    let cancelled = false
    void loadCanonNames()
      .then((names) => {
        if (!cancelled) setLoadedCanonNames(names)
      })
      .catch((error: unknown) => {
        logger.warn("[proofread-panel] loadCanonNames failed", toErrorMessage(error))
      })
    return () => {
      cancelled = true
    }
  }, [open, canonNames, loadCanonNames])

  const effectiveCanonNames = canonNames ?? loadedCanonNames

  useEffect(() => {
    if (!open || effectiveCanonNames.length === 0 || dynamicPinyinFn) return
    let cancelled = false
    setPinyinState("loading")
    void loadDynamicPinyinResolver()
      .then((resolver) => {
        if (cancelled) return
        setDynamicPinyinFn(() => resolver)
        setPinyinState("ready")
      })
      .catch((error: unknown) => {
        logger.warn("[proofread-panel] dynamic import('pinyin-pro') failed", toErrorMessage(error))
        if (!cancelled) setPinyinState("error")
      })
    return () => {
      cancelled = true
    }
  }, [open, effectiveCanonNames.length, dynamicPinyinFn])

  return { effectiveCanonNames, dynamicPinyinFn, pinyinState }
}

/**
 * 独立 React.lazy 离线中文校对与 `[待补]` 跳表面板。
 */
export function ProofreadPanel({
  open = true,
  text,
  chapterTitle,
  defaultEraPack = "none",
  canonNames,
  loadCanonNames,
  pinyinResolver,
  onJumpToRange,
  onReplaceRange,
  onClose,
  className = "",
}: ProofreadPanelProps) {
  const { t } = useTranslation()
  const [eraPack, setEraPack] = useState<EraPackId>(defaultEraPack)
  const [activeTab, setActiveTab] = useState<ProofreadFilterTab>("all")

  useEffect(() => {
    setEraPack(defaultEraPack)
  }, [defaultEraPack])

  const { effectiveCanonNames, dynamicPinyinFn, pinyinState } = useCanonAndPinyinLoader(
    open,
    canonNames,
    loadCanonNames,
    pinyinResolver,
  )

  const baseReport = useMemo(
    () =>
      open
        ? runOfflineZhProofread(text, {
            eraPack,
            enableRules: { homophone_canon: false, placeholder: false },
          })
        : null,
    [open, text, eraPack],
  )

  const placeholders = useMemo(() => (open ? scanPlaceholderJumpTable(text) : []), [open, text])

  const homophoneIssues = useMemo(
    () =>
      open && effectiveCanonNames.length > 0
        ? detectHomophoneCanonTypos(text, {
            canonNames: effectiveCanonNames,
            pinyinFn: dynamicPinyinFn,
          })
        : [],
    [open, text, effectiveCanonNames, dynamicPinyinFn],
  )

  const mergedIssues = useMemo(() => {
    if (!baseReport) return []
    return [...baseReport.issues, ...homophoneIssues, ...toPlaceholderIssues(placeholders)].sort(
      (a, b) => a.start - b.start || a.category.localeCompare(b.category),
    )
  }, [baseReport, homophoneIssues, placeholders])

  const tabCounts = useMemo<Record<ProofreadFilterTab, number>>(
    () => ({
      all: mergedIssues.length,
      placeholders: placeholders.length,
      placeholder: placeholders.length,
      homophone_canon: homophoneIssues.length,
      punctuation: baseReport?.countsByCategory.punctuation ?? 0,
      de_di_de: baseReport?.countsByCategory.de_di_de ?? 0,
      repeated_char: baseReport?.countsByCategory.repeated_char ?? 0,
      era_forbidden: baseReport?.countsByCategory.era_forbidden ?? 0,
    }),
    [mergedIssues.length, placeholders.length, homophoneIssues.length, baseReport],
  )

  const visibleIssues = useMemo(() => {
    if (activeTab === "all") return mergedIssues
    if (activeTab === "placeholders") return []
    return mergedIssues.filter((item) => item.category === activeTab)
  }, [activeTab, mergedIssues])

  if (!open) return null

  return (
    <section
      aria-label={t("editor.proofread.title", { defaultValue: "离线中文校对与待补跳表" })}
      data-testid="proofread-panel"
      className={`flex flex-col gap-3 rounded-xl border border-border/80 bg-popover p-3.5 text-popover-foreground shadow-lg ${className}`}
    >
      <ProofreadPanelHeader
        chapterTitle={chapterTitle}
        durationMs={baseReport?.durationMs ?? 0}
        onClose={onClose}
      />

      <PlaceholderBlockerBanner
        placeholders={placeholders}
        onShowPlaceholders={() => setActiveTab("placeholders")}
      />

      <ProofreadToolbar
        eraPack={eraPack}
        onEraPackChange={setEraPack}
        canonCount={effectiveCanonNames.length}
        pinyinState={pinyinState}
        activeTab={activeTab}
        tabCounts={tabCounts}
        onSelectTab={setActiveTab}
      />

      <div className="max-h-96 overflow-y-auto pr-0.5">
        <ProofreadResultBody
          activeTab={activeTab}
          placeholders={placeholders}
          visibleIssues={visibleIssues}
          onJumpToRange={onJumpToRange}
          onReplaceRange={onReplaceRange}
        />
      </div>

      <footer className="flex items-center justify-between border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <ShieldCheck className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {t("editor.proofread.readOnlyNotice", {
            defaultValue: "只读建议模式 · 仅点击单条「替换此项」才改写选区",
          })}
        </span>
        <span className="font-mono tabular-nums">
          {t("editor.proofread.charCount", {
            count: text.length,
            defaultValue: "{{count}} 字",
          })}
        </span>
      </footer>
    </section>
  )
}

export default ProofreadPanel
