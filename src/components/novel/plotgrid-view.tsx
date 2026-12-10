import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { GitFork, Table } from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { listSnapshots, findChapterFileByNumber } from "@/lib/novel/chapter"
import { loadForeshadowingTracker } from "@/lib/novel/memory"
import type { Foreshadowing } from "@/lib/novel/memory"
import {
  PlotgridSubwayMap,
  type PlotlineCellMark,
  type PlotlineRow,
} from "./plotgrid-subway-map"

/**
 * PlotgridView — 情节线×章节矩阵 + SVG 情节线地铁图（F-010 + MOD-12）。
 *
 * G-002 resolution：不新建独立 plotline 实体 —— plotline 行复用伏笔池
 * （foreshadowing-tracker 条目派生），列=章节标记（snapshots 派生），
 * 单元格=该情节线在章节的参与标记（埋设/推进/回收）。全部只读派生。
 */

export type { PlotlineCellMark, PlotlineRow }

/** 从伏笔条目派生 plotline 参与单元格（埋设章 + 推进章列表 + 回收章）。 */
export function derivePlotlineParticipation(
  item: Pick<Foreshadowing, "plantedChapter" | "advancedChapters" | "resolvedChapter">,
): Array<{ chapterNumber: number; mark: PlotlineCellMark }> {
  const cells: Array<{ chapterNumber: number; mark: PlotlineCellMark }> = [
    { chapterNumber: item.plantedChapter, mark: "planted" },
  ]
  for (const chapter of item.advancedChapters ?? []) {
    if (!cells.some((c) => c.chapterNumber === chapter)) {
      cells.push({ chapterNumber: chapter, mark: "advanced" })
    }
  }
  if (
    typeof item.resolvedChapter === "number" &&
    !cells.some((c) => c.chapterNumber === item.resolvedChapter)
  ) {
    cells.push({ chapterNumber: item.resolvedChapter, mark: "resolved" })
  }
  return cells.sort((a, b) => a.chapterNumber - b.chapterNumber)
}

export function derivePlotlineRows(items: Foreshadowing[]): PlotlineRow[] {
  return items.map((item) => ({
    id: item.id,
    name: item.name,
    status: item.status,
    participation: derivePlotlineParticipation(item),
  }))
}

const MARK_CLASS: Record<PlotlineCellMark, string> = {
  planted: "bg-warning",
  advanced: "bg-accent",
  resolved: "bg-success",
}

const STATUS_BADGE: Record<string, string> = {
  planted: "bg-warning/15 text-warning-foreground",
  advanced: "bg-accent text-accent-foreground",
  resolved: "bg-success/15 text-success-foreground",
}

function PlotgridMatrixTable({
  rows,
  visibleChapters,
  onOpenChapter,
}: {
  readonly rows: readonly PlotlineRow[]
  readonly visibleChapters: readonly number[]
  readonly onOpenChapter: (chapterNumber: number) => void
}) {
  const { t } = useTranslation()
  return (
    <table className="w-full border-collapse text-xs" data-plotgrid-matrix="true">
      <thead>
        <tr className="border-b">
          <th className="sticky left-0 z-10 min-w-[140px] bg-background px-2 py-2 text-left font-semibold">
            {t("novel.plotgrid.plotline")}
          </th>
          {visibleChapters.map((chapter) => (
            <th key={chapter} className="min-w-[48px] px-1 py-2 text-center font-medium text-muted-foreground">
              {t("novel.plotgrid.chapterShort", { num: chapter })}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id} className="border-b last:border-b-0 hover:bg-muted/30">
            <td className="sticky left-0 z-10 bg-background px-2 py-2">
              <div className="flex items-center gap-1.5">
                <span className="max-w-[96px] truncate font-medium" title={row.name}>{row.name}</span>
                <span className={`shrink-0 rounded px-1 py-0.5 text-xs ${STATUS_BADGE[row.status] ?? ""}`}>
                  {row.status === "resolved"
                    ? t("novel.foreshadowing.resolved")
                    : row.status === "advanced"
                      ? t("novel.foreshadowing.advanced")
                      : t("novel.foreshadowing.planted")}
                </span>
              </div>
            </td>
            {visibleChapters.map((chapter) => {
              const cell = row.participation.find((p) => p.chapterNumber === chapter)
              const markLabel = cell
                ? cell.mark === "planted"
                  ? t("novel.foreshadowing.planted")
                  : cell.mark === "advanced"
                    ? t("novel.foreshadowing.advanced")
                    : t("novel.foreshadowing.resolved")
                : undefined
              return (
                <td key={chapter} className="px-1 py-2 text-center" data-plotgrid-cell={`${row.id}:${chapter}`} data-plotgrid-mark={cell?.mark ?? ""}>
                  {cell ? (
                    <button
                      type="button"
                      onClick={() => onOpenChapter(chapter)}
                      title={t("novel.plotgrid.openChapter", { num: chapter, defaultValue: `打开第${chapter}章` })}
                      aria-label={`${row.name} · ${markLabel} · ${t("novel.plotgrid.openChapter", { num: chapter, defaultValue: `打开第${chapter}章` })}`}
                      className="rounded-full p-1 hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className={`block h-2.5 w-2.5 rounded-full align-middle ${MARK_CLASS[cell.mark]}`} aria-hidden="true" />
                    </button>
                  ) : (
                    <span className="text-muted-foreground/25" aria-hidden="true">·</span>
                  )}
                </td>
              )
            })}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export interface PlotgridViewProps {
  readonly defaultViewMode?: "matrix" | "subway"
  readonly onChapterOpened?: (path: string) => void
}

export function PlotgridView({ defaultViewMode = "matrix", onChapterOpened }: PlotgridViewProps = {}) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const [rows, setRows] = useState<PlotlineRow[]>([])
  const [chapters, setChapters] = useState<number[]>([])
  const [loading, setLoading] = useState(true)
  const [rangeFrom, setRangeFrom] = useState("")
  const [rangeTo, setRangeTo] = useState("")
  const [viewMode, setViewMode] = useState<"matrix" | "subway">(defaultViewMode)

  useEffect(() => {
    if (!project) return
    let cancelled = false
    setLoading(true)
    ;(async () => {
      try {
        const [store, snapshotNumbers] = await Promise.all([
          loadForeshadowingTracker(project.path),
          listSnapshots(project.path),
        ])
        if (cancelled) return
        setRows(derivePlotlineRows(store.items))
        setChapters(snapshotNumbers.filter((n) => n > 0).sort((a, b) => a - b))
      } catch {
        if (!cancelled) {
          setRows([])
          setChapters([])
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [project, dataVersion])

  const fromNum = rangeFrom.trim() === "" ? -Infinity : Number(rangeFrom)
  const toNum = rangeTo.trim() === "" ? Infinity : Number(rangeTo)
  const visibleChapters = chapters.filter((n) => n >= fromNum && n <= toNum)

  const handleOpenChapter = useCallback(async (chapterNumber: number) => {
    /* v8 ignore next -- 守卫：!project 已提前返回 */
    if (!project) return
    const path = await findChapterFileByNumber(project.path, chapterNumber)
    if (path) {
      setSelectedFile(path)
      onChapterOpened?.(path)
    }
  }, [onChapterOpened, project, setSelectedFile])

  if (!project) return null

  const legendItems: Array<{ mark: PlotlineCellMark; labelKey: string }> = [
    { mark: "planted", labelKey: "novel.foreshadowing.planted" },
    { mark: "advanced", labelKey: "novel.foreshadowing.advanced" },
    { mark: "resolved", labelKey: "novel.foreshadowing.resolved" },
  ]

  return (
    <div className="flex h-full flex-col">
      <div className="border-b px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Table className="h-4 w-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold">{t("novel.plotgrid.title")}</h2>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center rounded border bg-muted/40 p-0.5 text-xs">
              <button type="button" data-testid="plotgrid-mode-matrix" onClick={() => setViewMode("matrix")} className={`flex items-center gap-1 rounded px-2 py-0.5 ${viewMode === "matrix" ? "bg-background font-medium text-foreground elevation-1" : "text-muted-foreground"}`}>
                <Table className="h-3 w-3" />
                {t("novel.plotgrid.modeMatrix", { defaultValue: "矩阵表格" })}
              </button>
              <button type="button" data-testid="plotgrid-mode-subway" onClick={() => setViewMode("subway")} className={`flex items-center gap-1 rounded px-2 py-0.5 ${viewMode === "subway" ? "bg-background font-medium text-foreground elevation-1" : "text-muted-foreground"}`}>
                <GitFork className="h-3 w-3" />
                {t("novel.plotgrid.modeSubway", { defaultValue: "情节线地铁图" })}
              </button>
            </div>
            {!loading && rows.length > 0 && viewMode === "matrix" && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                {legendItems.map(({ mark, labelKey }) => (
                  <span key={mark} className="flex items-center gap-1">
                    <span className={`inline-block h-2 w-2 rounded-full ${MARK_CLASS[mark]}`} aria-hidden="true" />
                    {t(labelKey)}
                  </span>
                ))}
              </div>
            )}
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <span>{t("novel.range.from", { defaultValue: "起" })}</span>
              <input type="number" value={rangeFrom} onChange={(e) => setRangeFrom(e.target.value)} placeholder="1" className="w-14 rounded border bg-background px-1 py-0.5" />
              <span>{t("novel.range.to", { defaultValue: "止" })}</span>
              <input type="number" value={rangeTo} onChange={(e) => setRangeTo(e.target.value)} placeholder="∞" className="w-14 rounded border bg-background px-1 py-0.5" />
            </div>
          </div>
        </div>
      </div>
      <div className="flex-1 overflow-auto scroll-fade-y p-3">
        {loading ? (
          <div className="space-y-2" role="status" aria-label={t("novel.plotgrid.loading")}>
            <div className="skeleton-bar h-8 w-full rounded-md" />
            <div className="skeleton-bar h-8 w-5/6 rounded-md" />
            <div className="skeleton-bar h-8 w-4/6 rounded-md" />
          </div>
        ) : rows.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 p-8 text-center text-sm text-muted-foreground">
            <Table className="h-8 w-8 text-muted-foreground" />
            <p>{t("novel.plotgrid.noData")}</p>
            <p className="text-xs italic">{t("novel.plotgrid.noDataHint")}</p>
          </div>
        ) : chapters.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 p-8 text-center text-sm text-muted-foreground">
            <Table className="h-8 w-8 text-muted-foreground" />
            <p>{t("novel.plotgrid.noChapters")}</p>
            <p className="text-xs italic">{t("novel.plotgrid.noChaptersHint")}</p>
          </div>
        ) : viewMode === "subway" ? (
          <PlotgridSubwayMap rows={rows} chapters={visibleChapters} onOpenChapter={(ch) => void handleOpenChapter(ch)} />
        ) : (
          <PlotgridMatrixTable rows={rows} visibleChapters={visibleChapters} onOpenChapter={(ch) => void handleOpenChapter(ch)} />
        )}
      </div>
    </div>
  )
}
