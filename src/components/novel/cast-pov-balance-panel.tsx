// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * cast-pov-balance-panel.tsx — 群像戏份均衡、配角冷宫告警与基础同场景 POV 跳切扫描面板（Issue #130.2）。
 *
 * 独立 React.lazy 面板，纯 CSS/SVG 轻条形图，零新依赖、100% 只读、零静态导入 `src/lib/novel/canon/**`；
 * 仅在面板打开且未注入别名表时按需动态 `import("@/lib/novel/canon")` 读取别称数据。
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, ArrowLeftRight, RefreshCw, Snowflake, Users } from "lucide-react"

import { toErrorMessage } from "@/lib/utils"
import {
  CAST_BALANCE_WINDOW_OPTIONS,
  analyzeCastScreentimeBalance,
  detectBasicSameScenePovSwitches,
  detectColdBenchCharacters,
  loadProjectCastChapters,
  type CastBalanceChapterInput,
  type CastBalanceWindowSize,
  type CastMemberScreentimeStat,
  type CastScreentimeBalanceReport,
  type ColdBenchReport,
  type SameScenePovScanReport,
} from "@/lib/novel/review"

const COLD_BENCH_THRESHOLD_OPTIONS = [3, 5, 8, 10] as const

export interface CastPovBalancePanelProps {
  readonly projectPath?: string
  readonly chapters?: readonly CastBalanceChapterInput[]
  readonly protagonists?: readonly string[]
  readonly supportingCast?: readonly string[]
  readonly entityAliases?: Readonly<Record<string, readonly string[]>>
  readonly initialWindow?: CastBalanceWindowSize
  readonly initialColdBenchThreshold?: number
  readonly aliasLoader?: (projectPath: string) => Promise<Readonly<Record<string, readonly string[]>>>
  readonly chapterLoader?: (projectPath: string) => Promise<{
    readonly chapters: readonly CastBalanceChapterInput[]
    readonly discoveredProtagonists?: readonly string[]
  }>
}

async function loadAliasesOnDemand(projectPath: string): Promise<Readonly<Record<string, readonly string[]>>> {
  try {
    const canonModule = await import("@/lib/novel/canon")
    const store = await canonModule.loadEntityAliases(projectPath)
    return store?.aliases ?? {}
  } catch (err) {
    console.warn("[cast-pov-balance-panel] 加载实体别称表失败，已降级为空映射:", toErrorMessage(err))
    return {}
  }
}

const fmtPct = (ratio: number): string => `${Math.round(ratio * 100)}%`

function ScreentimeBarChart({ members }: { readonly members: readonly CastMemberScreentimeStat[] }) {
  const { t } = useTranslation()
  const visible = members.slice(0, 12)
  if (visible.length === 0) return null
  const rowH = 26, labelW = 88, barW = 220, valW = 76
  const svgW = labelW + barW + valW, svgH = visible.length * rowH + 8

  return (
    <div className="overflow-x-auto rounded-lg border border-border/60 bg-background/60 p-3">
      <svg
        data-testid="cast-balance-bar-svg"
        viewBox={`0 0 ${svgW} ${svgH}`}
        width="100%"
        height={svgH}
        role="img"
        aria-label={t("reviewCenter.castPovBalance.chartAriaLabel", { defaultValue: "群像戏份占比条形图" })}
        className="max-w-[460px]"
      >
        {visible.map((m, i) => {
          const w = Math.max(m.mentionShare > 0 ? 4 : 0, Math.round(m.mentionShare * barW))
          const label = m.canonicalName.length > 6 ? `${m.canonicalName.slice(0, 6)}…` : m.canonicalName
          return (
            <g key={m.canonicalName} transform={`translate(0, ${i * rowH + 4})`}>
              <text x={0} y={13} className="fill-foreground text-[11px] font-medium" dominantBaseline="middle">{label}</text>
              <rect x={labelW} y={6} width={barW} height={13} rx={4} className="fill-muted/60" />
              <rect x={labelW} y={6} width={w} height={13} rx={4} className={m.role === "protagonist" ? "fill-primary" : "fill-info/80"} />
              <text x={labelW + barW + 8} y={13} className="fill-muted-foreground text-[11px] tabular-nums" dominantBaseline="middle">
                {`${fmtPct(m.mentionShare)} (${m.chaptersPresent}章)`}
              </text>
            </g>
          )
        })}
      </svg>
    </div>
  )
}

function ScreentimeSummaryGrid({
  balance, coldBench, povReport,
}: {
  readonly balance: CastScreentimeBalanceReport
  readonly coldBench: ColdBenchReport
  readonly povReport: SameScenePovScanReport
}) {
  const { t } = useTranslation()
  const cards = [
    { id: "cast-summary-protagonist-appearance", label: t("reviewCenter.castPovBalance.protagonistAppearance", { defaultValue: "主角出场率" }), value: fmtPct(balance.protagonistAppearanceRate) },
    { id: "cast-summary-protagonist-share", label: t("reviewCenter.castPovBalance.protagonistShare", { defaultValue: "主角戏份占比" }), value: fmtPct(balance.protagonistMentionShare) },
    { id: "cast-summary-cold-bench-count", label: t("reviewCenter.castPovBalance.coldBenchCount", { defaultValue: "冷宫配角告警" }), value: String(coldBench.alerts.length) },
    { id: "cast-summary-pov-switch-count", label: t("reviewCenter.castPovBalance.povSwitchCount", { defaultValue: "同场景 POV 跳切" }), value: String(povReport.switchCount) },
  ]
  return (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
      {cards.map((c) => (
        <div key={c.id} data-testid={c.id} className="rounded-lg border border-border/60 bg-background/60 p-3">
          <p className="text-[11px] text-muted-foreground">{c.label}</p>
          <p className="mt-1 text-base font-semibold tabular-nums text-foreground">{c.value}</p>
        </div>
      ))}
    </div>
  )
}

function ColdBenchSection({
  coldBench, threshold, onThresholdChange,
}: {
  readonly coldBench: ColdBenchReport; readonly threshold: number; readonly onThresholdChange: (next: number) => void
}) {
  const { t } = useTranslation()
  return (
    <section data-testid="cast-cold-bench-section" className="space-y-2.5 rounded-lg border border-border/60 bg-background/50 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Snowflake className="h-3.5 w-3.5 text-info" aria-hidden="true" />
          {t("reviewCenter.castPovBalance.coldBenchHeading", { defaultValue: "核心配角冷宫告警" })}
        </h3>
        <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <span>{t("reviewCenter.castPovBalance.coldBenchThresholdLabel", { defaultValue: "缺席阈值" })}</span>
          <select
            data-testid="cast-cold-bench-threshold"
            aria-label={t("reviewCenter.castPovBalance.coldBenchThresholdLabel", { defaultValue: "缺席阈值" })}
            value={threshold}
            onChange={(e) => onThresholdChange(Number(e.target.value))}
            className="rounded border border-border bg-background px-1.5 py-0.5 text-[11px] text-foreground"
          >
            {COLD_BENCH_THRESHOLD_OPTIONS.map((opt) => (
              <option key={opt} value={opt}>{t("reviewCenter.castPovBalance.thresholdOption", { count: opt, defaultValue: `>= ${opt} 章` })}</option>
            ))}
          </select>
        </label>
      </div>
      {coldBench.alerts.length === 0 ? (
        <p data-testid="cast-cold-bench-empty" className="text-xs text-muted-foreground">
          {t("reviewCenter.castPovBalance.coldBenchEmpty", { defaultValue: "当前无核心配角触达冷宫缺席阈值。" })}
        </p>
      ) : (
        <ul data-testid="cast-cold-bench-list" className="space-y-1.5">
          {coldBench.alerts.map((item) => (
            <li key={item.characterName} data-testid={`cast-cold-bench-item-${item.characterName}`} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/50 bg-background/80 px-3 py-2 text-xs">
              <div className="space-y-0.5">
                <div className="flex items-center gap-1.5">
                  <span className="font-medium text-foreground">{item.characterName}</span>
                  <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${item.severity === "critical" ? "bg-destructive/15 text-destructive" : "bg-warning/15 text-warning-foreground"}`}>
                    {item.severity === "critical"
                      ? t("reviewCenter.castPovBalance.severityCritical", { defaultValue: "深度冷宫 · P2" })
                      : t("reviewCenter.castPovBalance.severityWarning", { defaultValue: "冷宫预警 · P2" })}
                  </span>
                </div>
                <p className="text-[11px] text-muted-foreground">{item.message}</p>
              </div>
              <span className="tabular-nums text-[11px] font-medium text-muted-foreground">
                {item.neverAppeared
                  ? t("reviewCenter.castPovBalance.neverAppeared", { defaultValue: "从未出场" })
                  : t("reviewCenter.castPovBalance.absentChapters", { count: item.absentChapters, defaultValue: `缺席 ${item.absentChapters} 章` })}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function SameScenePovSection({ povReport }: { readonly povReport: SameScenePovScanReport }) {
  const { t } = useTranslation()
  return (
    <section data-testid="cast-pov-switches-section" className="space-y-2.5 rounded-lg border border-border/60 bg-background/50 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <ArrowLeftRight className="h-3.5 w-3.5 text-warning-foreground" aria-hidden="true" />
          {t("reviewCenter.castPovBalance.povSwitchHeading", { defaultValue: "基础同场景 POV 跳切扫描" })}
        </h3>
        <span className="text-[11px] text-muted-foreground">
          {t("reviewCenter.castPovBalance.scenesScanned", { count: povReport.totalScenesScanned, defaultValue: `已扫描 ${povReport.totalScenesScanned} 个场景` })}
        </span>
      </div>
      {povReport.findings.length === 0 ? (
        <p data-testid="cast-pov-switches-empty" className="text-xs text-muted-foreground">
          {t("reviewCenter.castPovBalance.povSwitchEmpty", { defaultValue: "当前滑窗内未发现无分场分隔符的同场景 POV 跳切。" })}
        </p>
      ) : (
        <ul data-testid="cast-pov-switches-list" className="space-y-1.5">
          {povReport.findings.map((f) => (
            <li key={`${f.chapterNumber}-${f.sceneIndex}-${f.lineNumber}-${f.toCharacter}`} data-testid="cast-pov-switch-item" className="space-y-1 rounded-md border border-border/50 bg-background/80 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">{`第 ${f.chapterNumber} 章 · 场景 ${f.sceneIndex} · L${f.lineNumber}：${f.fromCharacter} → ${f.toCharacter}`}</span>
                <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[10px] font-medium text-warning-foreground">
                  {f.kind === "explicit_pov_marker"
                    ? t("reviewCenter.castPovBalance.kindExplicitMarker", { defaultValue: "显式视角标签切换 · P2" })
                    : t("reviewCenter.castPovBalance.kindAnchorShift", { defaultValue: "同场景锚点跳切 · P2" })}
                </span>
              </div>
              <p className="text-[11px] text-muted-foreground">{f.excerpt}</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function CastPovBalanceHeader({
  balance, windowSize, onWindowChange, showRefresh, loading, onRefresh,
}: {
  readonly balance: CastScreentimeBalanceReport; readonly windowSize: CastBalanceWindowSize
  readonly onWindowChange: (next: CastBalanceWindowSize) => void
  readonly showRefresh: boolean; readonly loading: boolean; readonly onRefresh: () => void
}) {
  const { t } = useTranslation()
  return (
    <header className="editorial-paper-sheet flex flex-wrap items-center justify-between gap-3 p-4">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Users className="h-4 w-4 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-foreground">{t("reviewCenter.castPovBalance.title", { defaultValue: "群像戏份均衡与 POV 跳切扫描" })}</h2>
          <span data-testid="cast-balance-p2-badge" className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
            {t("reviewCenter.castPovBalance.p2Badge", { defaultValue: "P2 建议级 · 不覆盖 Consistency P0" })}
          </span>
        </div>
        <p className="text-xs text-muted-foreground">
          {balance.chapterRange
            ? t("reviewCenter.castPovBalance.chapterRangeSummary", { start: balance.chapterRange[0], end: balance.chapterRange[1], count: balance.analyzedChapterCount, defaultValue: `当前滑窗：第 ${balance.chapterRange[0]}–${balance.chapterRange[1]} 章（共 ${balance.analyzedChapterCount} 章，纯本地只读确定性扫描）` })
            : t("reviewCenter.castPovBalance.noChaptersSummary", { defaultValue: "纯本地零 LLM 只读分析：统计 5/10/20 章滑窗戏份、配角冷宫与基础同场景 POV 跳切。" })}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div role="tablist" aria-label={t("reviewCenter.castPovBalance.windowSelectorLabel", { defaultValue: "滑窗章数切换" })} className="inline-flex rounded-md border border-border bg-background/80 p-0.5 text-xs">
          {CAST_BALANCE_WINDOW_OPTIONS.map((opt) => (
            <button
              key={opt}
              type="button"
              role="tab"
              aria-selected={windowSize === opt}
              data-testid={`cast-balance-window-${opt}`}
              onClick={() => onWindowChange(opt)}
              className={`rounded px-2.5 py-1 transition-colors ${windowSize === opt ? "qm-selected font-medium" : "text-muted-foreground qm-hover"}`}
            >
              {t("reviewCenter.castPovBalance.windowLabel", { count: opt, defaultValue: `近 ${opt} 章` })}
            </button>
          ))}
        </div>
        {showRefresh ? (
          <button type="button" data-testid="cast-balance-refresh" onClick={onRefresh} disabled={loading} className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground transition-colors qm-hover disabled:opacity-50">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
            {t("reviewCenter.castPovBalance.refresh", { defaultValue: "重新扫描" })}
          </button>
        ) : null}
      </div>
    </header>
  )
}

function CastDistributionSection({ members }: { readonly members: readonly CastMemberScreentimeStat[] }) {
  const { t } = useTranslation()
  return (
    <section className="editorial-paper-sheet space-y-3 p-4">
      <h3 className="text-xs font-semibold text-foreground">{t("reviewCenter.castPovBalance.distributionHeading", { defaultValue: "窗口内角色戏份占比与出场率" })}</h3>
      {members.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("reviewCenter.castPovBalance.noTrackedCast", { defaultValue: "未检测到已登记的主角或核心配角名录。" })}</p>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          <ScreentimeBarChart members={members} />
          <ul data-testid="cast-balance-member-list" className="space-y-1.5 text-xs">
            {members.map((m) => (
              <li key={m.canonicalName} data-testid={`cast-balance-member-${m.canonicalName}`} className="flex items-center justify-between gap-2 rounded-md border border-border/50 bg-background/60 px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-foreground">{m.canonicalName}</span>
                  <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {m.role === "protagonist"
                      ? t("reviewCenter.castPovBalance.roleProtagonist", { defaultValue: "主角" })
                      : t("reviewCenter.castPovBalance.roleSupporting", { defaultValue: "配角" })}
                  </span>
                </div>
                <span className="tabular-nums text-[11px] text-muted-foreground">
                  {`出场 ${fmtPct(m.appearanceRate)} · 提及 ${m.mentionCount} 次 (${fmtPct(m.mentionShare)})`}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

function useCastPovPanelData(params: Pick<CastPovBalancePanelProps, "projectPath" | "chapters" | "entityAliases" | "aliasLoader" | "chapterLoader">) {
  const { projectPath, chapters, entityAliases, aliasLoader, chapterLoader } = params
  const [loadedChapters, setLoadedChapters] = useState<readonly CastBalanceChapterInput[]>([])
  const [discoveredProtagonists, setDiscoveredProtagonists] = useState<readonly string[]>([])
  const [loadedAliases, setLoadedAliases] = useState<Readonly<Record<string, readonly string[]>>>({})
  const [loading, setLoading] = useState(false)
  const [errorDetail, setErrorDetail] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)

  useEffect(() => {
    if (!projectPath) return
    const needsChapters = chapters === undefined
    const needsAliases = entityAliases === undefined
    if (!needsChapters && !needsAliases) return
    let cancelled = false
    setLoading(true)
    setErrorDetail(null)
    void Promise.all([
      needsChapters ? (chapterLoader ?? ((p: string) => loadProjectCastChapters(p, 20)))(projectPath) : Promise.resolve(null),
      needsAliases ? (aliasLoader ?? loadAliasesOnDemand)(projectPath) : Promise.resolve(null),
    ])
      .then(([chRes, aliasRes]) => {
        if (cancelled) return
        if (chRes) { setLoadedChapters(chRes.chapters); setDiscoveredProtagonists(chRes.discoveredProtagonists ?? []) }
        if (aliasRes) setLoadedAliases(aliasRes)
      })
      .catch((err: unknown) => {
        const detail = toErrorMessage(err)
        console.warn("[cast-pov-balance-panel] 加载群像戏份数据失败:", detail)
        if (!cancelled) setErrorDetail(detail)
      })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [aliasLoader, chapterLoader, chapters, entityAliases, projectPath, reloadNonce])

  const refresh = useCallback(() => setReloadNonce((n) => n + 1), [])
  return { effectiveChapters: chapters ?? loadedChapters, effectiveAliases: entityAliases ?? loadedAliases, discoveredProtagonists, loading, errorDetail, refresh }
}

export function CastPovBalancePanel({
  projectPath, chapters, protagonists, supportingCast, entityAliases,
  initialWindow = 10, initialColdBenchThreshold = 5, aliasLoader, chapterLoader,
}: CastPovBalancePanelProps) {
  const { t } = useTranslation()
  const [windowSize, setWindowSize] = useState<CastBalanceWindowSize>(initialWindow)
  const [coldBenchThreshold, setColdBenchThreshold] = useState<number>(initialColdBenchThreshold)
  const { effectiveChapters, effectiveAliases, discoveredProtagonists, loading, errorDetail, refresh } =
    useCastPovPanelData({ projectPath, chapters, entityAliases, aliasLoader, chapterLoader })

  const effectiveProtagonists = useMemo(
    () => (protagonists && protagonists.length > 0 ? protagonists : discoveredProtagonists),
    [discoveredProtagonists, protagonists],
  )
  const balance = useMemo(
    () => analyzeCastScreentimeBalance(effectiveChapters, { windowChapters: windowSize, protagonists: effectiveProtagonists, supportingCast, entityAliases: effectiveAliases }),
    [effectiveAliases, effectiveChapters, effectiveProtagonists, supportingCast, windowSize],
  )
  const coldBench = useMemo(
    () => detectColdBenchCharacters(effectiveChapters, { protagonists: effectiveProtagonists, supportingCast, entityAliases: effectiveAliases, thresholdChapters: coldBenchThreshold }),
    [coldBenchThreshold, effectiveAliases, effectiveChapters, effectiveProtagonists, supportingCast],
  )
  const povReport = useMemo(() => {
    const slice = [...effectiveChapters].sort((a, b) => a.chapterNumber - b.chapterNumber).slice(-windowSize)
    return detectBasicSameScenePovSwitches(slice, { protagonists: effectiveProtagonists, entityAliases: effectiveAliases })
  }, [effectiveAliases, effectiveChapters, effectiveProtagonists, windowSize])

  return (
    <div data-testid="cast-pov-balance-panel" className="h-full space-y-4 overflow-y-auto p-4 subtle-scroll">
      <CastPovBalanceHeader balance={balance} windowSize={windowSize} onWindowChange={setWindowSize} showRefresh={Boolean(projectPath)} loading={loading} onRefresh={refresh} />
      {errorDetail ? (
        <div data-testid="cast-balance-error" role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
          {t("reviewCenter.castPovBalance.loadFailed", { error: errorDetail, defaultValue: `读取章节或别称数据失败：${errorDetail}` })}
        </div>
      ) : null}
      {balance.analyzedChapterCount === 0 && !loading ? (
        <div data-testid="cast-balance-empty" className="editorial-paper-sheet p-6 text-center text-xs text-muted-foreground">
          {t("reviewCenter.castPovBalance.emptyChapters", { defaultValue: "暂无可分析的正式章节，请先完成至少一章正文后再查看群像戏份均衡。" })}
        </div>
      ) : (
        <>
          <ScreentimeSummaryGrid balance={balance} coldBench={coldBench} povReport={povReport} />
          {balance.alerts.length > 0 ? (
            <div data-testid="cast-balance-alerts" className="space-y-1.5 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-warning-foreground">
              {balance.alerts.map((a) => (
                <p key={a.kind} className="flex items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{a.message}</span>
                </p>
              ))}
            </div>
          ) : null}
          <CastDistributionSection members={balance.members} />
          <div className="grid gap-4 lg:grid-cols-2">
            <ColdBenchSection coldBench={coldBench} threshold={coldBenchThreshold} onThresholdChange={setColdBenchThreshold} />
            <SameScenePovSection povReport={povReport} />
          </div>
        </>
      )}
    </div>
  )
}
