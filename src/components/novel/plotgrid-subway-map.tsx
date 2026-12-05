/**
 * plotgrid-subway-map.tsx — SVG 情节线地铁图（复用 PlotlineRow 与 chapters）。
 *
 * 为每条情节线分配稳定轨道色彩与 Y 轴泳道，绘制光滑贝塞尔轨道、章节点站点、
 * 同章多线索交汇枢纽连线及 Story Threads 6 态徽章映射；点击站点跳转章节。
 *
 * @license MIT © Niko Buddy
 */
import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import type { Foreshadowing } from "@/lib/novel/memory"

export type PlotlineCellMark = "planted" | "advanced" | "resolved"

export interface PlotlineRow {
  id: string
  name: string
  status: Foreshadowing["status"]
  participation: Array<{ chapterNumber: number; mark: PlotlineCellMark }>
}

export type StoryThreadSixState =
  | "planted"
  | "advanced"
  | "foreshadowed"
  | "active"
  | "cliffhanger"
  | "resolved"

export const STORY_THREAD_SIX_STATE_META: Readonly<
  Record<
    StoryThreadSixState,
    { readonly key: string; readonly defaultLabel: string; readonly color: string; readonly badgeClass: string }
  >
> = {
  planted: {
    key: "novel.plotgrid.threadState.planted",
    defaultLabel: "埋设",
    color: "#d97706",
    badgeClass: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  },
  foreshadowed: {
    key: "novel.plotgrid.threadState.foreshadowed",
    defaultLabel: "暗伏",
    color: "#7c3aed",
    badgeClass: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  },
  advanced: {
    key: "novel.plotgrid.threadState.advanced",
    defaultLabel: "推进",
    color: "#0284c7",
    badgeClass: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  },
  active: {
    key: "novel.plotgrid.threadState.active",
    defaultLabel: "活跃",
    color: "#059669",
    badgeClass: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  },
  cliffhanger: {
    key: "novel.plotgrid.threadState.cliffhanger",
    defaultLabel: "悬念",
    color: "#e11d48",
    badgeClass: "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  },
  resolved: {
    key: "novel.plotgrid.threadState.resolved",
    defaultLabel: "回收",
    color: "#16a34a",
    badgeClass: "bg-green-500/15 text-green-700 dark:text-green-300",
  },
}

const STORY_THREAD_SIX_STATES: readonly StoryThreadSixState[] = [
  "planted",
  "foreshadowed",
  "advanced",
  "active",
  "cliffhanger",
  "resolved",
]

const SUBWAY_TRACK_COLORS: readonly string[] = [
  "#2563eb",
  "#d97706",
  "#059669",
  "#dc2626",
  "#7c3aed",
  "#0891b2",
  "#db2777",
  "#65a30d",
]

export function deriveStoryThreadSixState(
  row: PlotlineRow,
  visibleChapters: readonly number[],
): StoryThreadSixState {
  if (row.status === "resolved") return "resolved"
  if (row.status === "abandoned") return "cliffhanger"
  const lastVisible = visibleChapters.length > 0 ? visibleChapters[visibleChapters.length - 1] : 0
  const lastTouch = row.participation.reduce((max, p) => Math.max(max, p.chapterNumber), 0)
  if (row.status === "advanced") {
    if (row.participation.length >= 2 && lastVisible > 0 && lastTouch >= lastVisible) return "active"
    return row.participation.length >= 3 ? "active" : "advanced"
  }
  if (lastVisible > 0 && lastTouch >= lastVisible && row.participation.length >= 2) {
    return "cliffhanger"
  }
  if (lastVisible > 0 && lastVisible - lastTouch >= 3) {
    return "foreshadowed"
  }
  return "planted"
}

function buildTrackSegmentPath(x1: number, x2: number, y: number, hasSkip: boolean, laneIndex: number): string {
  if (!hasSkip) return `M ${x1} ${y} L ${x2} ${y}`
  const midX = (x1 + x2) / 2
  const arcOffset = laneIndex % 2 === 0 ? -12 : 12
  return `M ${x1} ${y} C ${midX} ${y + arcOffset}, ${midX} ${y + arcOffset}, ${x2} ${y}`
}

export interface PlotgridSubwayMapProps {
  readonly rows: readonly PlotlineRow[]
  readonly chapters: readonly number[]
  readonly onOpenChapter: (chapterNumber: number) => void
}

interface SubwayLaneTrackProps {
  readonly row: PlotlineRow
  readonly rowIdx: number
  readonly y: number
  readonly leftAxisW: number
  readonly svgWidth: number
  readonly chapters: readonly number[]
  readonly chapterIndexMap: ReadonlyMap<number, number>
  readonly chapterX: ReadonlyMap<number, number>
  readonly onOpenChapter: (chapterNumber: number) => void
}

function SubwayLaneTrack({
  row,
  rowIdx,
  y,
  leftAxisW,
  svgWidth,
  chapters,
  chapterIndexMap,
  chapterX,
  onOpenChapter,
}: SubwayLaneTrackProps) {
  const { t } = useTranslation()
  const color = SUBWAY_TRACK_COLORS[rowIdx % SUBWAY_TRACK_COLORS.length]!
  const sixState = deriveStoryThreadSixState(row, chapters)
  const stateMeta = STORY_THREAD_SIX_STATE_META[sixState]
  const stations = row.participation
    .filter((p) => chapterX.has(p.chapterNumber) && chapterIndexMap.has(p.chapterNumber))
    .map((p) => ({
      ...p,
      x: chapterX.get(p.chapterNumber)!,
      colIndex: chapterIndexMap.get(p.chapterNumber)!,
    }))
    .sort((a, b) => a.colIndex - b.colIndex)

  return (
    <g data-testid={`subway-lane-${row.id}`}>
      <line x1={leftAxisW} y1={y} x2={svgWidth - 16} y2={y} stroke={color} strokeOpacity={0.14} strokeWidth={1.5} strokeDasharray="4 4" />
      <foreignObject x={4} y={y - 16} width={leftAxisW - 14} height={32}>
        <div className="flex h-full items-center justify-between gap-1.5 pr-1 text-xs">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: color }} />
            <span className="truncate font-medium text-foreground" title={row.name}>{row.name}</span>
          </span>
          <span
            data-testid={`subway-thread-badge-${row.id}`}
            data-thread-state={sixState}
            className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${stateMeta.badgeClass}`}
          >
            {t(stateMeta.key, { defaultValue: stateMeta.defaultLabel })}
          </span>
        </div>
      </foreignObject>

      {stations.slice(0, -1).map((st, idx) => {
        const next = stations[idx + 1]!
        return (
          <path
            key={`seg-${row.id}-${st.chapterNumber}-${next.chapterNumber}-${idx}`}
            d={buildTrackSegmentPath(st.x, next.x, y, next.colIndex - st.colIndex > 1, rowIdx)}
            fill="none"
            stroke={color}
            strokeWidth={3.5}
            strokeLinecap="round"
          />
        )
      })}

      {stations.map((st, idx) => {
        const markState: StoryThreadSixState = st.mark === "resolved" ? "resolved" : st.mark === "advanced" ? "advanced" : "planted"
        const markColor = STORY_THREAD_SIX_STATE_META[markState].color
        const label = `${row.name} · ${t("novel.plotgrid.openChapter", { num: st.chapterNumber, defaultValue: `打开第${st.chapterNumber}章` })}`
        return (
          <g
            key={`st-${row.id}-${st.chapterNumber}-${idx}`}
            role="button"
            tabIndex={0}
            aria-label={label}
            data-testid={`subway-station-${row.id}-${st.chapterNumber}`}
            className="cursor-pointer"
            onClick={() => onOpenChapter(st.chapterNumber)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault()
                onOpenChapter(st.chapterNumber)
              }
            }}
          >
            <title>{label}</title>
            <circle cx={st.x} cy={y} r={8.5} fill="#ffffff" stroke={color} strokeWidth={3} />
            <circle cx={st.x} cy={y} r={4} fill={markColor} />
          </g>
        )
      })}
    </g>
  )
}

export function PlotgridSubwayMap({ rows, chapters, onOpenChapter }: PlotgridSubwayMapProps) {
  const { t } = useTranslation()
  const leftAxisW = 216
  const colStep = 76
  const topMargin = 42
  const rowStep = 56
  const svgWidth = Math.max(460, leftAxisW + chapters.length * colStep + 36)
  const svgHeight = Math.max(140, topMargin + rows.length * rowStep + 24)

  const chapterIndexMap = useMemo(() => {
    const map = new Map<number, number>()
    chapters.forEach((ch, idx) => map.set(ch, idx))
    return map
  }, [chapters])

  const chapterX = useMemo(() => {
    const map = new Map<number, number>()
    chapters.forEach((ch, idx) => map.set(ch, leftAxisW + idx * colStep + colStep / 2))
    return map
  }, [chapters])

  const interchangeHubs = useMemo(() => {
    const hubs: Array<{ chapter: number; x: number; minY: number; maxY: number }> = []
    for (const ch of chapters) {
      const ys: number[] = []
      rows.forEach((row, rowIdx) => {
        if (row.participation.some((p) => p.chapterNumber === ch)) {
          ys.push(topMargin + rowIdx * rowStep + rowStep / 2)
        }
      })
      const x = chapterX.get(ch)
      if (ys.length >= 2 && x !== undefined) {
        hubs.push({ chapter: ch, x, minY: Math.min(...ys), maxY: Math.max(...ys) })
      }
    }
    return hubs
  }, [chapters, rows, chapterX])

  return (
    <div data-testid="plotgrid-subway-map" className="space-y-3">
      <div data-testid="plotgrid-subway-legend" className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/20 px-3 py-2 text-xs">
        <span className="font-medium text-muted-foreground">
          {t("novel.plotgrid.subwayLegendTitle", { defaultValue: "Story Threads 六态：" })}
        </span>
        {STORY_THREAD_SIX_STATES.map((state) => {
          const meta = STORY_THREAD_SIX_STATE_META[state]
          return (
            <span
              key={state}
              data-testid={`subway-legend-${state}`}
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ${meta.badgeClass}`}
            >
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: meta.color }} aria-hidden="true" />
              {t(meta.key, { defaultValue: meta.defaultLabel })}
            </span>
          )
        })}
      </div>

      <div className="overflow-x-auto rounded-lg border bg-card p-2">
        <svg data-testid="plotgrid-subway-svg" width={svgWidth} height={svgHeight} viewBox={`0 0 ${svgWidth} ${svgHeight}`} className="block select-none">
          {chapters.map((ch) => {
            const x = chapterX.get(ch) ?? 0
            return (
              <g key={`col-${ch}`}>
                <line x1={x} y1={topMargin} x2={x} y2={svgHeight - 16} stroke="currentColor" strokeOpacity={0.08} strokeDasharray="3 3" />
                <text x={x} y={24} textAnchor="middle" className="fill-muted-foreground text-[11px] font-medium">
                  {t("novel.plotgrid.chapterShort", { num: ch })}
                </text>
              </g>
            )
          })}
          {interchangeHubs.map((hub) => (
            <line key={`hub-${hub.chapter}`} data-testid={`subway-hub-${hub.chapter}`} x1={hub.x} y1={hub.minY} x2={hub.x} y2={hub.maxY} stroke="currentColor" strokeOpacity={0.28} strokeWidth={5} strokeLinecap="round" />
          ))}
          {rows.map((row, rowIdx) => (
            <SubwayLaneTrack
              key={row.id}
              row={row}
              rowIdx={rowIdx}
              y={topMargin + rowIdx * rowStep + rowStep / 2}
              leftAxisW={leftAxisW}
              svgWidth={svgWidth}
              chapters={chapters}
              chapterIndexMap={chapterIndexMap}
              chapterX={chapterX}
              onOpenChapter={onOpenChapter}
            />
          ))}
        </svg>
      </div>
    </div>
  )
}
