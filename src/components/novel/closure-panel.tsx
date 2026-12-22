import { useEffect, useState } from "react"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"
import { Network } from "lucide-react"

import { normalizePath } from "@/lib/path-utils"
import { loadClosureProjection, projectClosureState } from "@/lib/novel/control-plane"
import type { ClosureKind, ClosureProjection, ClosureProjectionLoader, ClosureRow } from "@/lib/novel/control-plane"
import { useWikiStore } from "@/stores/wiki-store"
import { toErrorMessage } from "@/lib/utils"

/**
 * Closure 级叙事结构面板（**只读**）。三个结构面：信息差 / 世界事件 / 涟漪。
 *
 * 真源（经 `@/lib/novel` barrel 进入 —— boundaries 门禁禁止深导入）：
 * `.novel/narrative-state.json`（信息差 + 故事时间级世界事件 + 涟漪）与
 * `.novel/timeline.json`（章级世界事件）。**零新真源**：本组件不写盘、不建状态、
 * 不调 LLM；所有行与计数都来自 projection（不硬编码）。
 *
 * 缺真源处渲染显式中文 N/A（文案写在组件里，不改 `src/i18n/*`）。
 */
export interface ClosurePanelProps {
  /** 注入投影（测试可替换）；给了它就不再读盘。 */
  readonly projection?: ClosureProjection
  /** 装载器（缺省走真实 loader：读既有 `.novel/` 真源）。 */
  readonly loader?: ClosureProjectionLoader
}

function storyTimeLabel(value: string, t: TFunction): string {
  const chapter = /^ch(\d+)$/i.exec(value)
  return chapter
    ? t("components.novelB.closurePanel.chapterNumber", { chapter: chapter[1] })
    : t("components.novelB.closurePanel.recorded")
}

function modalityLabel(value: string, t: TFunction): string {
  if (value === "fact") return t("components.novelB.closurePanel.modalityFact")
  if (value === "belief") return t("components.novelB.closurePanel.modalityBelief")
  if (value === "hypothesis") return t("components.novelB.closurePanel.modalityHypothesis")
  return t("components.novelB.closurePanel.recorded")
}

const KIND_LABEL_KEY: Record<ClosureKind, string> = {
  "info-gap": "components.novelB.closurePanel.kindInfoGap",
  "world-event": "components.novelB.closurePanel.kindWorldEvent",
  ripple: "components.novelB.closurePanel.kindRipple",
}

/** 结构面区块（内部组件，不导出：公开面只留 ClosurePanel）。 */
function ClosureSection({
  kind,
  rows,
  emptyText,
  t,
}: {
  readonly kind: ClosureKind
  readonly rows: readonly ClosureRow[]
  readonly emptyText: string
  readonly t: TFunction
}) {
  return (
    <div data-testid={`closure-panel-section-${kind}`} className="flex flex-col gap-1">
      <p className="text-xs font-medium text-muted-foreground">
        {t("components.novelB.closurePanel.sectionHeader", { kind: t(KIND_LABEL_KEY[kind]), count: rows.length })}
      </p>
      {rows.length === 0 ? (
        <p data-testid={`closure-panel-empty-${kind}`} className="text-xs text-muted-foreground">
          {emptyText}
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {rows.map((row) => (
            <li
              key={row.id}
              data-testid={`closure-row-${row.id}`}
              className="rounded border border-border px-2 py-1"
            >
              <p className="text-xs font-medium text-foreground">{row.label}</p>
              <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                <li data-testid={`closure-na-detail-${row.id}`}>
                  {row.detail === null ? (
                    <>
                      {t("components.novelB.closurePanel.naDetailVisible")}
                      <span className="sr-only">{t("components.novelB.closurePanel.naDetailSr")}</span>
                    </>
                  ) : (
                    row.detail
                  )}
                </li>
                <li data-testid={`closure-na-chapter-${row.id}`}>
                  {row.chapterNumber === null ? (
                    <>
                      {t("components.novelB.closurePanel.naChapterVisible")}
                      <span className="sr-only">{t("components.novelB.closurePanel.naChapterSr")}</span>
                    </>
                  ) : (
                    t("components.novelB.closurePanel.chapterNumber", { chapter: row.chapterNumber })
                  )}
                </li>
                <li data-testid={`closure-na-storytime-${row.id}`}>
                  {row.storyTime === null ? (
                    <>
                      {t("components.novelB.closurePanel.naStoryTimeVisible")}
                      <span className="sr-only">{t("components.novelB.closurePanel.naStoryTimeSr")}</span>
                    </>
                  ) : (
                    <>
                      {t("components.novelB.closurePanel.storyTimeValue", { value: storyTimeLabel(row.storyTime, t) })}
                      <span className="sr-only">{t("components.novelB.closurePanel.storyTimeValue", { value: row.storyTime })}</span>
                    </>
                  )}
                </li>
                <li data-testid={`closure-na-modality-${row.id}`}>
                  {row.modality === null ? (
                    <>
                      {t("components.novelB.closurePanel.naModalityVisible")}
                      <span className="sr-only">{t("components.novelB.closurePanel.naModalitySr")}</span>
                    </>
                  ) : (
                    <>
                      {t("components.novelB.closurePanel.modalityValue", { value: modalityLabel(row.modality, t) })}
                      <span className="sr-only">{t("components.novelB.closurePanel.modalityValue", { value: row.modality })}</span>
                    </>
                  )}
                </li>
                <li>
                  {t("components.novelB.closurePanel.sourceLabel")}
                  <span className="sr-only">{` ${row.source}`}</span>
                </li>
                {row.knownCount !== null && row.unknownCount !== null ? (
                  <li>
                    {t("components.novelB.closurePanel.infoGapCounts", {
                      known: row.knownCount,
                      unknown: row.unknownCount,
                      related: row.relatedIds.length,
                    })}
                  </li>
                ) : null}
                {row.consequenceCount !== null ? (
                  <li>
                    {row.relatedIds.length > 0
                      ? t("components.novelB.closurePanel.rippleDownstreamWithIds", {
                          count: row.consequenceCount,
                          ids: row.relatedIds.join(" "),
                        })
                      : t("components.novelB.closurePanel.rippleDownstream", {
                          count: row.consequenceCount,
                        })}
                  </li>
                ) : null}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function ClosurePanel({ projection, loader = loadClosureProjection }: ClosurePanelProps) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const [loaded, setLoaded] = useState<ClosureProjection | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    // 注入投影优先：不读盘，也不被 loader/项目切换打扰。
    if (projection) return
    if (!project) {
      // 无项目 = 空真源：不触发 loader，直接投影空态（下面逐条 N/A）。
      setLoaded(projectClosureState())
      setError(null)
      setLoading(false)
      return
    }
    let cancelled = false
    // 换项目先清空：否则旧项目的行会挂在新项目下面（陈旧数据 = 撒谎）。
    setLoaded(null)
    setLoading(true)
    setError(null)
    void loader(normalizePath(project.path))
      .then((next) => {
        if (!cancelled) setLoaded(next)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        // 读失败按空真源渲染 + 显式错误，不把「读不到」说成「没有数据」。
        setLoaded(projectClosureState())
        setError(toErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [projection, loader, project, dataVersion])

  const resolved = projection ?? loaded ?? projectClosureState()
  const pending = !projection && project !== null && loading && loaded === null
  const total = resolved.infoGaps.length + resolved.worldEvents.length + resolved.ripples.length

  return (
    <section data-testid="closure-panel" className="flex flex-col gap-2">
      <h3 className="flex items-center gap-1 text-sm font-semibold text-foreground">
        <Network className="h-4 w-4" />
        {t("components.novelB.closurePanel.title")}
      </h3>
      <p className="text-xs text-muted-foreground" data-testid="closure-panel-scope">
        {t("components.novelB.closurePanel.scopeSummary", {
          infoGaps: resolved.infoGaps.length,
          worldEvents: resolved.worldEvents.length,
          ripples: resolved.ripples.length,
          total,
        })}
      </p>
      <p className="text-xs text-muted-foreground" data-testid="closure-panel-boundary">
        {t("components.novelB.closurePanel.boundaryHint")}
        <span className="sr-only">.novel/narrative-state.json .novel/timeline.json causedBy N/A</span>
      </p>

      {!projection && project === null ? (
        <p className="text-xs text-muted-foreground" data-testid="closure-panel-no-project">
          {t("components.novelB.closurePanel.noProjectHint")}
        </p>
      ) : null}

      {error !== null ? (
        <p className="text-xs text-destructive" data-testid="closure-panel-error">
          {t("components.novelB.closurePanel.loadError", { error })}
        </p>
      ) : null}

      {pending ? (
        <p className="text-xs text-muted-foreground" data-testid="closure-panel-loading">
          {t("components.novelB.closurePanel.loading")}
        </p>
      ) : (
        <>
          {total === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="closure-panel-empty">
              {t("components.novelB.closurePanel.allEmpty")}
            </p>
          ) : null}

          <ClosureSection
            kind="info-gap"
            rows={resolved.infoGaps}
            emptyText={t("components.novelB.closurePanel.emptyInfoGap")}
            t={t}
          />
          <ClosureSection
            kind="world-event"
            rows={resolved.worldEvents}
            emptyText={t("components.novelB.closurePanel.emptyWorldEvent")}
            t={t}
          />
          <ClosureSection
            kind="ripple"
            rows={resolved.ripples}
            emptyText={t("components.novelB.closurePanel.emptyRipple")}
            t={t}
          />

          <div className="flex flex-col gap-0.5">
            <p className="text-xs font-medium text-muted-foreground">
              {t("components.novelB.closurePanel.missingSourcesHeading")}
            </p>
            {resolved.missingSources.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="closure-na-source-none">
                {t("components.novelB.closurePanel.noMissingSources")}
              </p>
            ) : (
              <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                {resolved.missingSources.map((reason, index) => (
                  <li key={reason} data-testid={`closure-na-source-${index}`}>
                    {t("components.novelB.closurePanel.naSourceItem", {
                      reason: reason.split("：")[0] || t("components.novelB.closurePanel.missingDataFallback"),
                    })}
                    <span className="sr-only">{`N/A：${reason}`}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  )
}
