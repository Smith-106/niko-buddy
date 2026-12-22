/**
 * title-studio-view.tsx — 标题工坊视图（机械筛选，无 LLM 许诺）。
 *
 * ## 职责
 *   - 读取 `.novel/asset-library/title_seed.json` 的种子条目（经 barrel 的
 *     `loadAssetLibraryArtifact`，与 asset-library-store 同款磁盘归口）；
 *   - 展示种子模式列表（pattern＋constraints）；
 *   - 候选标题输入（多行文本，每行一个候选）＋「筛选」按钮调纯函数
 *     `forgeTitles`，输出通过/淘汰两组结果＋逐条命中明细；
 *   - 无种子时诚实空态（不造条目、不许诺生成效果）。
 *
 * ## 边界
 *   - 机械层（ADR-19）：筛选是「候选标题须含锚点子串」机械判据，零模型调用；
 *     本视图不生成标题，只做可证筛选。
 *   - 快照说明：`loadAssetLibrarySnapshot` 只给计数/守恒/健康、不含种子条目，
 *     故种子行取自同一文件的 `loadAssetLibraryArtifact`（同一磁盘真源）。
 *
 * 中文标签直书（与 asset-library-view 同款约定，零新增 i18n 键）。
 *
 * @license MIT © Niko Buddy
 */

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import type { TFunction } from "i18next"
import { Sparkles } from "lucide-react"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { ReportCallout, ReportPage, ReportSection } from "./report-page"
import { forgeTitles } from "@/lib/novel/director"
import { loadAssetLibraryArtifact, TITLE_SEED_ENTRY_SCHEMA } from "@/lib/novel/skills"
import type { TitleForgeReport } from "@/lib/novel/director"
import type { TitleSeedEntry } from "@/lib/novel/skills"
import { toErrorMessage } from "@/lib/utils"

export interface TitleStudioViewProps {
  readonly projectPath: string
}

/**
 * artifact 条目收窄为标题种子（BGH-20261019 m9/MINOR-2：改走真源 schema 规范化入口；
 * `passthrough()` 容忍历史脏字段，失败项丢弃不猜；已知的可选字段 projectId/modelHint
 * 透传保留，其余未知键剥离不渲染）。
 */
function toTitleSeedEntry(entry: unknown): TitleSeedEntry | null {
  const parsed = TITLE_SEED_ENTRY_SCHEMA.passthrough().safeParse(entry)
  if (!parsed.success) return null
  const { entryId, pattern, constraints, examples, projectId, modelHint } = parsed.data
  return { entryId, pattern, constraints, examples, projectId, modelHint }
}

/** 淘汰/通过原因码 → 本地化文案（machine-readable 原因码保留展示，可对账）。 */
function reasonLabel(reason: string, t: TFunction): string {
  if (reason === "no_seed_pattern_match") return t("components.novelE.titleStudioView.reasonNoSeedMatch")
  if (reason === "below_min_constraint_hits") return t("components.novelE.titleStudioView.reasonBelowMinConstraints")
  return t("components.novelE.titleStudioView.reasonPassed")
}

function TitleStudioInputSection({
  draft,
  onDraftChange,
  onFilter,
  disabled,
  hint,
}: {
  readonly draft: string
  readonly onDraftChange: (value: string) => void
  readonly onFilter: () => void
  readonly disabled: boolean
  readonly hint: string | null
}) {
  const { t } = useTranslation()
  return (
    <ReportSection title={t("components.novelE.titleStudioView.inputSectionTitle")} className="h-full">
      <div className="flex flex-col gap-2">
        <label htmlFor="title-studio-input" className="text-sm font-medium text-foreground">
          {t("components.novelE.titleStudioView.inputLabel")}
        </label>
        <textarea
          id="title-studio-input"
          data-testid="title-input"
          value={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          rows={7}
          placeholder={t("components.novelE.titleStudioView.inputPlaceholder")}
          className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <div className="flex flex-wrap items-center gap-3 pt-1">
          <button
            type="button"
            data-testid="title-filter"
            onClick={onFilter}
            disabled={disabled}
            className="editorial-press inline-flex items-center justify-center rounded-full bg-primary px-5 py-1.5 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          >
            {t("components.novelE.titleStudioView.filterButton")}
          </button>
          {hint ? (
            <p data-testid="title-hint" className="text-xs text-muted-foreground">
              {hint}
            </p>
          ) : null}
        </div>
      </div>
    </ReportSection>
  )
}

function TitleStudioSeedsSection({ seeds }: { readonly seeds: readonly TitleSeedEntry[] }) {
  const { t } = useTranslation()
  return (
    <ReportSection title={t("components.novelE.titleStudioView.seedsSectionTitle")}>
      <p className="text-xs text-muted-foreground">
        {t("components.novelE.titleStudioView.seedsDescription")}
      </p>
      <ul data-testid="title-seeds" className="grid grid-cols-1 gap-2 md:grid-cols-2">
        {seeds.map((seed) => (
          <li
            key={seed.entryId}
            data-testid={`title-seed-${seed.entryId}`}
            className="rounded-lg bg-secondary/45 px-3 py-2 text-xs"
          >
            <div className="text-sm font-medium text-foreground">
              {t("components.novelE.titleStudioView.seedPattern", { pattern: seed.pattern })}
            </div>
            <div className="mt-0.5 text-muted-foreground">
              {seed.constraints.length > 0
                ? t("components.novelE.titleStudioView.seedConstraints", {
                    constraints: seed.constraints.join(" / "),
                  })
                : t("components.novelE.titleStudioView.seedNoConstraints")}
            </div>
          </li>
        ))}
      </ul>
    </ReportSection>
  )
}

function TitleStudioResultGroup({
  report,
  admitted,
}: {
  readonly report: TitleForgeReport
  readonly admitted: boolean
}) {
  const { t } = useTranslation()
  const rows = report.rows.filter((row) => row.admitted === admitted)
  const testId = admitted ? "title-admitted" : "title-rejected"
  const heading = admitted
    ? t("components.novelE.titleStudioView.admittedHeading", { count: rows.length })
    : t("components.novelE.titleStudioView.rejectedHeading", { count: rows.length })
  return (
    <section data-testid={testId} className="flex min-w-0 flex-col gap-2">
      <h3 className="text-sm font-semibold text-foreground">{heading}</h3>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("components.novelE.titleStudioView.none")}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {rows.map((row) => (
            <li
              key={row.candidateId}
              data-testid={`title-row-${row.candidateId}`}
              className="rounded-lg bg-secondary/45 px-3 py-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium text-foreground">{row.title}</span>
                <span className="text-xs text-muted-foreground">
                  {t("components.novelE.titleStudioView.rowSummary", {
                    seedMatches: row.seedMatchCount,
                    constraintHits: row.totalConstraintHits,
                    reason: reasonLabel(row.reason, t),
                  })}
                  <span className="sr-only">{row.reason}</span>
                </span>
              </div>
              <ul className="mt-1 flex flex-col gap-1 pl-4 text-xs text-muted-foreground">
                {row.seedRows.map((seedRow) => (
                  <li key={seedRow.seedEntryId}>
                    <span>
                      {t("components.novelE.titleStudioView.seedRowDetail", {
                        seedId: seedRow.seedEntryId,
                        matchStatus: seedRow.patternMatched
                          ? t("components.novelE.titleStudioView.patternMatched")
                          : t("components.novelE.titleStudioView.patternMissed"),
                        matched: seedRow.matchedCount,
                        total: seedRow.totalCount,
                      })}
                    </span>
                    {seedRow.constraintChecks.length > 0 ? (
                      <ul className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-xs">
                        {seedRow.constraintChecks.map((check) => (
                          <li key={`${seedRow.seedEntryId}:${check.constraint}`} className="rounded bg-card px-1.5 py-0.5 text-foreground">
                            {check.hit
                              ? t("components.novelE.titleStudioView.constraintHit", {
                                  constraint: check.constraint,
                                })
                              : t("components.novelE.titleStudioView.constraintMissed", {
                                  constraint: check.constraint,
                                })}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function TitleStudioResultSection({ report }: { readonly report: TitleForgeReport }) {
  const { t } = useTranslation()
  return (
    <ReportSection title={t("components.novelE.titleStudioView.resultSectionTitle")}>
      <div data-testid="title-result" className="flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">
          {t("components.novelE.titleStudioView.resultSummary", {
            total: report.rows.length,
            admitted: report.admitted.length,
            rejected: report.rejected.length,
          })}
        </p>
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <TitleStudioResultGroup report={report} admitted={true} />
          <TitleStudioResultGroup report={report} admitted={false} />
        </div>
      </div>
    </ReportSection>
  )
}

export function TitleStudioView({ projectPath }: TitleStudioViewProps) {
  const { t } = useTranslation()
  const [seeds, setSeeds] = useState<readonly TitleSeedEntry[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [draft, setDraft] = useState("")
  const [report, setReport] = useState<TitleForgeReport | null>(null)
  const [showEmptyHint, setShowEmptyHint] = useState(false)

  useEffect(() => {
    if (!projectPath) {
      setSeeds([])
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    void loadAssetLibraryArtifact(projectPath, "title_seed")
      .then((artifact) => {
        if (cancelled) return
        const entries = artifact === null ? [] : artifact.entries
        const normalized: TitleSeedEntry[] = []
        for (const entry of entries) {
          const seed = toTitleSeedEntry(entry)
          if (seed !== null) normalized.push(seed)
        }
        setSeeds(normalized)
      })
      .catch((error) => {
        // 装载失败：不臆造种子，落诚实空态并展示原因。
        if (cancelled) return
        setSeeds([])
        setLoadError(toErrorMessage(error))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [projectPath])

  const seedList = seeds ?? []
  const hasSeeds = seedList.length > 0

  const runFilter = () => {
    const lines = draft.split("\n")
    const candidates: Array<{ candidateId: string; title: string }> = []
    for (let index = 0; index < lines.length; index += 1) {
      const title = (lines[index] ?? "").trim()
      if (title.length === 0) continue
      candidates.push({ candidateId: `candidate-${candidates.length + 1}`, title })
    }
    if (candidates.length === 0) {
      setReport(null)
      setShowEmptyHint(true)
      return
    }
    setShowEmptyHint(false)
    // 机械筛选：纯函数 forgeTitles，零模型调用；ts 由调用方（本视图）注入。
    setReport(forgeTitles({ candidates, seeds: seedList, ts: new Date().toISOString() }))
  }

  return (
    <ReportPage
      testId="title-studio-view"
      title={t("components.novelE.titleStudioView.pageTitle")}
      description={t("components.novelE.titleStudioView.pageDescription")}
    >
      <ReportSection title={t("components.novelE.titleStudioView.nextStepTitle")}>
        <p className="text-base font-medium">
          {loading
            ? t("components.novelE.titleStudioView.nextLoading")
            : !hasSeeds
              ? t("components.novelE.titleStudioView.nextNoSeeds")
              : t("components.novelE.titleStudioView.nextReady")}
        </p>
      </ReportSection>
      {!loading && loadError ? (
        <ReportCallout tone="error" testId="title-error">
          {t("components.novelE.titleStudioView.readFailed", { error: loadError })}
        </ReportCallout>
      ) : null}
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
        <TitleStudioInputSection
          draft={draft}
          onDraftChange={setDraft}
          onFilter={runFilter}
          disabled={loading || !hasSeeds}
          hint={showEmptyHint ? t("components.novelE.titleStudioView.emptyInputHint") : null}
        />
        <div className="flex min-w-0 flex-col gap-4">
          {loading ? (
            <ReportSection title={t("components.novelE.titleStudioView.seedsSectionTitle")}>
              <p data-testid="title-loading" className="text-xs text-muted-foreground">
                {t("components.novelE.titleStudioView.loadingSeeds")}
              </p>
            </ReportSection>
          ) : !hasSeeds ? (
            <ReportSection title={t("components.novelE.titleStudioView.seedsSectionTitle")}>
              <EditorialEmptyState
                surface="plain"
                testId="title-empty"
                className="min-h-0 py-6 sm:py-8"
                icon={<Sparkles className="h-5 w-5" />}
                title={t("components.novelE.titleStudioView.emptyTitle")}
                description={t("components.novelE.titleStudioView.emptyDescription")}
              >
                <span className="sr-only">{t("components.novelE.titleStudioView.emptySr")}</span>
              </EditorialEmptyState>
            </ReportSection>
          ) : (
            <TitleStudioSeedsSection seeds={seedList} />
          )}
          {report ? <TitleStudioResultSection report={report} /> : null}
        </div>
      </div>
    </ReportPage>
  )
}
