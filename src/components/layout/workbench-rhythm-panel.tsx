// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * 全书写作工作台节奏热力日历（WorkbenchView 可视化组件）：
 * - 只读聚合 `wiki/chapters/*.md` + `.novel/status.json` + `.novel/run-events.jsonl`，不新建任何第二真源；
 * - 提供「章节节奏热力矩阵」「28 天事件节律热力带」「章节字数波浪图（ECharts 懒加载）」三联视图；
 * - 点击任意章节格或波浪柱，直接定位到该章正文编辑器。
 */

import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Activity, BookOpen, CalendarDays, Flame } from "lucide-react"
import { listDirectory, readFile } from "@/commands/fs"
import { flattenMdFiles } from "./knowledge-tree-helpers"
import { loadNovelSessionStatus, type NovelSessionStatus } from "@/lib/novel/control-plane"
import {
  createFsRunEventLedgerStoreDeps,
  loadRunEventLedgerStore,
  type RunEvent,
} from "@/lib/novel/pipeline"
import { stripFrontmatter } from "@/lib/text-chunker"
import { isTauri } from "@/lib/platform"
import { normalizePath } from "@/lib/path-utils"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import { logger, toErrorMessage } from "@/lib/utils"
import { canRenderCanvasCharts, useVisualThemePalette } from "@/lib/visual-theme-palette"
import type { FileNode } from "@/types/wiki"
import type { WorkbenchRhythmChartPoint } from "./workbench-rhythm-echarts"

const LazyWorkbenchRhythmECharts = lazy(() => import("./workbench-rhythm-echarts"))

export type RhythmGateState = "pass" | "repair" | "draft" | "none"

export interface ChapterRhythmTile {
  readonly id: string
  readonly filePath: string
  readonly chapterNumber: number
  readonly label: string
  readonly title: string
  readonly words: number
  readonly intensity: 0 | 1 | 2 | 3 | 4
  readonly gateState: RhythmGateState
  readonly score: number | null
}

export interface DailyActivityCell {
  readonly dateKey: string
  readonly shortLabel: string
  readonly count: number
  readonly level: 0 | 1 | 2 | 3 | 4
}

export interface WorkbenchRhythmData {
  readonly chapters: readonly ChapterRhythmTile[]
  readonly dailyActivity: readonly DailyActivityCell[]
  readonly hasDailyActivity: boolean
  readonly totalChapters: number
  readonly totalBookChapters: number
  readonly totalWords: number
  readonly avgWords: number
  readonly maxWords: number
  readonly activeDaysCount: number
  readonly totalEventsIn28Days: number
  readonly latestScore: number | null
  readonly passedChapters: number
  readonly repairChapters: number
}

export interface ChapterContentInput {
  readonly filePath: string
  readonly fileName: string
  readonly content: string
  readonly words?: number
  readonly title?: string
}

export interface WorkbenchRhythmLoadOptions {
  readonly status?: NovelSessionStatus | null | Promise<NovelSessionStatus | null>
  readonly chapterEntries?: FileNode[] | Promise<FileNode[]>
  readonly dataVersion?: number
}

const MAX_SAMPLED_CHAPTERS = 60
const DAILY_WINDOW_DAYS = 28
const RHYTHM_READ_CONCURRENCY = 6

interface CachedChapterRhythmMeta {
  readonly mtimeMs: number
  readonly words: number
  readonly title: string
}

interface WorkbenchRhythmProjectCache {
  readonly perChapter: Map<string, CachedChapterRhythmMeta>
  readonly snapshot?: {
    readonly dataVersion: number
    readonly data: WorkbenchRhythmData | null
  }
}

const workbenchRhythmCache = new Map<string, WorkbenchRhythmProjectCache>()

registerProjectResetCallback("workbench-rhythm-cache", () => {
  workbenchRhythmCache.clear()
})

/** 清空工作台节奏模块级缓存（供项目重置或测试隔离使用）。 */
export function resetWorkbenchRhythmCache(): void {
  workbenchRhythmCache.clear()
}

/** 读取指定项目与数据版本的节奏快照缓存（避免切换页签/视图重复加载）。 */
export function getCachedWorkbenchRhythmSnapshot(
  projectPath: string,
  dataVersion: number,
): WorkbenchRhythmData | null | undefined {
  const normalized = normalizePath(projectPath).trim()
  if (!normalized) return undefined
  const cached = workbenchRhythmCache.get(normalized)?.snapshot
  return cached && cached.dataVersion === dataVersion ? cached.data : undefined
}

function parseChapterNumberFromName(fileName: string, fallbackIndex: number): number {
  const cn = fileName.match(/第\s*(\d+)\s*[章节回话]/)
  if (cn) return Number.parseInt(cn[1], 10)
  const ch = fileName.match(/(?:^|[^a-z])ch(?:apter)?[-_ ]?(\d+)/i)
  if (ch) return Number.parseInt(ch[1], 10)
  const shortC = fileName.match(/(?:^|[^a-z])c[-_ ]?(\d+)/i)
  if (shortC) return Number.parseInt(shortC[1], 10)
  const lead = fileName.match(/^(\d+)/)
  if (lead) return Number.parseInt(lead[1], 10)
  return fallbackIndex
}

function extractChapterTitle(content: string, fileName: string): string {
  const { body } = stripFrontmatter(content)
  const heading = body.match(/^\s*#\s+(.+)$/m)
  if (heading?.[1]?.trim()) return heading[1].trim()
  return fileName.replace(/\.md$/i, "")
}

function countChapterWords(content: string): number {
  const { body } = stripFrontmatter(content)
  return body.replace(/\s+/g, "").length
}

function computeWordIntensity(words: number, avgWords: number): 0 | 1 | 2 | 3 | 4 {
  if (words <= 0) return 0
  const ref = Math.max(avgWords, 1200)
  const ratio = words / ref
  if (ratio < 0.55) return 1
  if (ratio < 0.9) return 2
  if (ratio < 1.25) return 3
  return 4
}

function resolveChapterGateMeta(
  chapterNumber: number,
  status: NovelSessionStatus | null,
): { gateState: RhythmGateState; score: number | null } {
  const optEntry = status?.book_optimization?.perChapter?.[chapterNumber]
  if (optEntry) {
    const snap = optEntry.after ?? optEntry.before
    const score = typeof snap?.sixDimMedian === "number" ? snap.sixDimMedian : null
    if (optEntry.status === "accepted" || (optEntry.status === "passed" && snap?.overallPassed !== false)) {
      return { gateState: "pass", score }
    }
    if (optEntry.status === "ready") {
      return { gateState: "draft", score }
    }
    if (
      optEntry.status === "manual_review" ||
      optEntry.status === "failed" ||
      optEntry.status === "rejected"
    ) {
      return { gateState: "repair", score }
    }
    if (snap && !snap.overallPassed) {
      return { gateState: "repair", score }
    }
    return { gateState: "none", score }
  }
  const activeChapter = status?.current_task?.chapter_number
  if (activeChapter === chapterNumber) {
    const draftStatus = status?.draft?.draft_status
    if (draftStatus === "accepted") return { gateState: "pass", score: null }
    if (draftStatus === "pending" || draftStatus === "ready") return { gateState: "draft", score: null }
  }
  return { gateState: "none", score: null }
}

function extractIsoDateKey(rawTs: string): string | null {
  const match = rawTs.match(/^(\d{4}-\d{2}-\d{2})/)
  if (!match) return null
  const parsed = Date.parse(`${match[1]}T00:00:00.000Z`)
  return Number.isFinite(parsed) ? match[1] : null
}

function buildDailyActivityCells(
  events: readonly RunEvent[],
  anchorDateIso?: string,
): { cells: DailyActivityCell[]; hasDailyActivity: boolean; activeDaysCount: number; totalEventsIn28Days: number } {
  const countsByDate = new Map<string, number>()
  let latestDateKey: string | null = null

  for (const event of events) {
    const key = extractIsoDateKey(event.ts)
    if (!key) continue
    countsByDate.set(key, (countsByDate.get(key) ?? 0) + 1)
    if (!latestDateKey || key > latestDateKey) latestDateKey = key
  }

  if (countsByDate.size === 0) {
    return { cells: [], hasDailyActivity: false, activeDaysCount: 0, totalEventsIn28Days: 0 }
  }

  const anchorKey = (anchorDateIso ? extractIsoDateKey(anchorDateIso) : null) ?? latestDateKey!
  const endMs = Date.parse(`${anchorKey}T00:00:00.000Z`)
  const rawCounts: Array<{ dateKey: string; shortLabel: string; count: number }> = []
  let maxCount = 0
  let activeDaysCount = 0
  let totalEventsIn28Days = 0

  for (let offset = DAILY_WINDOW_DAYS - 1; offset >= 0; offset -= 1) {
    const dayDate = new Date(endMs - offset * 86_400_000)
    const dateKey = dayDate.toISOString().slice(0, 10)
    const count = countsByDate.get(dateKey) ?? 0
    if (count > 0) activeDaysCount += 1
    if (count > maxCount) maxCount = count
    totalEventsIn28Days += count
    rawCounts.push({ dateKey, shortLabel: dateKey.slice(5), count })
  }

  const cells: DailyActivityCell[] = rawCounts.map((item) => {
    let level: 0 | 1 | 2 | 3 | 4 = 0
    if (item.count > 0 && maxCount > 0) {
      const ratio = item.count / maxCount
      if (ratio <= 0.25) level = 1
      else if (ratio <= 0.5) level = 2
      else if (ratio <= 0.75) level = 3
      else level = 4
    }
    return { ...item, level }
  })

  return { cells, hasDailyActivity: true, activeDaysCount, totalEventsIn28Days }
}

/** 纯函数：从章节正文、status.json 与 run-events.jsonl 派生工作台节奏热力日历数据。 */
export function deriveWorkbenchRhythmData(args: {
  chapters: readonly ChapterContentInput[]
  status: NovelSessionStatus | null
  ledgerEvents: readonly RunEvent[]
  anchorDateIso?: string
  totalBookChapters?: number
}): WorkbenchRhythmData {
  const { chapters, status, ledgerEvents, anchorDateIso, totalBookChapters } = args
  const parsed = chapters
    .filter((entry) => {
      const lower = entry.fileName.toLowerCase()
      return lower.endsWith(".md") && lower !== "index.md" && lower !== "readme.md"
    })
    .map((entry, idx) => {
      const chapterNumber = parseChapterNumberFromName(entry.fileName, idx + 1)
      const words = typeof entry.words === "number" ? entry.words : countChapterWords(entry.content)
      const title = typeof entry.title === "string" ? entry.title : extractChapterTitle(entry.content, entry.fileName)
      return { ...entry, chapterNumber, words, title }
    })
    .sort((a, b) => a.chapterNumber - b.chapterNumber || a.fileName.localeCompare(b.fileName))

  const totalChapters = parsed.length
  const totalWords = parsed.reduce((sum, item) => sum + item.words, 0)
  const avgWords = totalChapters > 0 ? Math.round(totalWords / totalChapters) : 0
  const maxWords = parsed.reduce((mx, item) => Math.max(mx, item.words), 0)

  let passedChapters = 0
  let repairChapters = 0
  let latestScore: number | null = null

  const tiles: ChapterRhythmTile[] = parsed.map((item) => {
    const meta = resolveChapterGateMeta(item.chapterNumber, status)
    if (meta.gateState === "pass") passedChapters += 1
    if (meta.gateState === "repair") repairChapters += 1
    if (meta.score !== null) latestScore = meta.score
    return {
      id: `${item.chapterNumber}:${item.filePath}`,
      filePath: item.filePath,
      chapterNumber: item.chapterNumber,
      label: `C${item.chapterNumber}`,
      title: item.title,
      words: item.words,
      intensity: computeWordIntensity(item.words, avgWords),
      gateState: meta.gateState,
      score: meta.score,
    }
  })

  const daily = buildDailyActivityCells(ledgerEvents, anchorDateIso)

  return {
    chapters: tiles,
    dailyActivity: daily.cells,
    hasDailyActivity: daily.hasDailyActivity,
    totalChapters,
    totalBookChapters: Math.max(totalChapters, totalBookChapters ?? totalChapters),
    totalWords,
    avgWords,
    maxWords,
    activeDaysCount: daily.activeDaysCount,
    totalEventsIn28Days: daily.totalEventsIn28Days,
    latestScore,
    passedChapters,
    repairChapters,
  }
}

async function readChaptersWithBoundedConcurrency(
  files: readonly { entry: FileNode }[],
  limit = RHYTHM_READ_CONCURRENCY,
): Promise<Array<string | null>> {
  if (files.length === 0) return []
  const results: Array<string | null> = Array.from({ length: files.length }, () => null)
  let nextIdx = 0
  const workerCount = Math.min(Math.max(limit, 1), files.length)
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx++
      if (idx >= files.length) return
      const target = files[idx].entry
      results[idx] = await readFile(target.path).catch((error: unknown) => {
        logger.warn("[workbench-rhythm]", "readFile chapter failed", {
          path: target.path,
          error: toErrorMessage(error),
        })
        return null
      })
    }
  })
  await Promise.all(workers)
  return results
}

export async function loadWorkbenchRhythmData(
  projectPath: string,
  options?: WorkbenchRhythmLoadOptions,
): Promise<WorkbenchRhythmData | null> {
  const normalized = normalizePath(projectPath).trim()
  if (!normalized || !isTauri()) return null

  if (typeof options?.dataVersion === "number") {
    const cachedSnap = workbenchRhythmCache.get(normalized)?.snapshot
    if (cachedSnap && cachedSnap.dataVersion === options.dataVersion) {
      return cachedSnap.data
    }
  }

  const [entries, status, ledger] = await Promise.all([
    options?.chapterEntries !== undefined
      ? Promise.resolve(options.chapterEntries)
      : listDirectory(`${normalized}/wiki/chapters`).catch((error: unknown) => {
          logger.warn("[workbench-rhythm] listDirectory failed", toErrorMessage(error))
          return []
        }),
    options?.status !== undefined
      ? Promise.resolve(options.status)
      : loadNovelSessionStatus(normalized).catch((error: unknown) => {
          logger.warn("[workbench-rhythm] loadNovelSessionStatus failed", toErrorMessage(error))
          return null
        }),
    loadRunEventLedgerStore(createFsRunEventLedgerStoreDeps(), normalized).catch((error: unknown) => {
      logger.warn("[workbench-rhythm] loadRunEventLedgerStore failed", toErrorMessage(error))
      return null
    }),
  ])

  const allMdFiles = flattenMdFiles(entries)
    .filter((entry) => {
      const lower = entry.name.toLowerCase()
      return lower.endsWith(".md") && lower !== "index.md" && lower !== "readme.md"
    })
    .sort(
      (a, b) =>
        parseChapterNumberFromName(a.name, 0) - parseChapterNumberFromName(b.name, 0) ||
        a.name.localeCompare(b.name),
    )
  const mdFiles = allMdFiles.slice(-MAX_SAMPLED_CHAPTERS)

  const prevPerChapter = workbenchRhythmCache.get(normalized)?.perChapter
  const nextPerChapter = new Map<string, CachedChapterRhythmMeta>()
  const chapters: ChapterContentInput[] = new Array(mdFiles.length)
  const filesToRead: Array<{ entry: FileNode; normPath: string; mtimeMs?: number; index: number }> = []

  for (let i = 0; i < mdFiles.length; i += 1) {
    const entry = mdFiles[i]
    const normPath = normalizePath(entry.path)
    const mtimeMs =
      typeof entry.mtime_ms === "number" && Number.isFinite(entry.mtime_ms) && entry.mtime_ms > 0
        ? entry.mtime_ms
        : undefined
    const cached = mtimeMs !== undefined ? prevPerChapter?.get(normPath) : undefined
    if (cached && cached.mtimeMs === mtimeMs) {
      nextPerChapter.set(normPath, cached)
      chapters[i] = {
        filePath: entry.path,
        fileName: entry.name,
        content: "",
        words: cached.words,
        title: cached.title,
      }
    } else {
      filesToRead.push({ entry, normPath, mtimeMs, index: i })
    }
  }

  const contents = await readChaptersWithBoundedConcurrency(filesToRead, RHYTHM_READ_CONCURRENCY)
  let failedReads = 0
  for (let i = 0; i < filesToRead.length; i += 1) {
    const item = filesToRead[i]
    const content = contents[i]
    if (content === null) {
      failedReads += 1
      chapters[item.index] = { filePath: item.entry.path, fileName: item.entry.name, content: "" }
      continue
    }
    const words = countChapterWords(content)
    const title = extractChapterTitle(content, item.entry.name)
    if (item.mtimeMs !== undefined) {
      nextPerChapter.set(item.normPath, { mtimeMs: item.mtimeMs, words, title })
    }
    chapters[item.index] = {
      filePath: item.entry.path,
      fileName: item.entry.name,
      content: "",
      words,
      title,
    }
  }

  const result = deriveWorkbenchRhythmData({
    chapters,
    status,
    ledgerEvents: ledger?.events ?? [],
    totalBookChapters: allMdFiles.length,
  })

  workbenchRhythmCache.set(normalized, {
    perChapter: nextPerChapter,
    ...(typeof options?.dataVersion === "number" && failedReads === 0
      ? { snapshot: { dataVersion: options.dataVersion, data: result } }
      : {}),
  })
  return result
}

const INTENSITY_CLASSES: Readonly<Record<0 | 1 | 2 | 3 | 4, string>> = {
  0: "border-border/70 bg-muted/50 text-muted-foreground",
  1: "border-primary/20 bg-primary/12 text-foreground",
  2: "border-primary/35 bg-primary/25 text-foreground",
  3: "border-primary/70 bg-primary/75 text-primary-foreground",
  4: "border-primary bg-primary text-primary-foreground",
}

const DAILY_LEVEL_CLASSES: Readonly<Record<0 | 1 | 2 | 3 | 4, string>> = {
  0: "border-border/60 bg-muted/40 text-muted-foreground",
  1: "border-primary/25 bg-primary/15 text-foreground",
  2: "border-primary/40 bg-primary/30 text-foreground",
  3: "border-primary/70 bg-primary/75 font-medium text-primary-foreground",
  4: "border-primary bg-primary font-semibold text-primary-foreground",
}

function gateDotClass(state: RhythmGateState): string | null {
  if (state === "pass") return "bg-success"
  if (state === "repair") return "bg-warning"
  if (state === "draft") return "bg-info"
  return null
}

function gateLabel(state: RhythmGateState, t: (k: string, opts?: Record<string, unknown>) => string): string {
  if (state === "pass") return t("wb.rhythm.statePass")
  if (state === "repair") return t("wb.rhythm.stateRepair")
  if (state === "draft") return t("wb.rhythm.stateDraft")
  return t("wb.rhythm.stateUnchecked")
}

function RhythmFallbackBars({
  chapters,
  maxWords,
  onSelectChapter,
}: {
  chapters: readonly ChapterRhythmTile[]
  maxWords: number
  onSelectChapter?: (filePath: string) => void
}) {
  const { t } = useTranslation()
  const safeMax = Math.max(maxWords, 1)
  const wordsUnit = t("wb.rhythm.wordsUnit")
  return (
    <div data-testid="workbench-rhythm-fallback" className="flex h-32 items-end gap-1 rounded-md border border-border/70 bg-muted/20 px-3 py-2">
      {chapters.slice(-24).map((ch) => {
        const pct = Math.max(8, Math.round((ch.words / safeMax) * 100))
        return (
          <button
            key={ch.id}
            type="button"
            title={`${ch.title} · ${ch.words.toLocaleString()} ${wordsUnit}`}
            onClick={() => onSelectChapter?.(ch.filePath)}
            className="group flex flex-1 flex-col items-center justify-end gap-1 focus-visible:outline-none"
          >
            <span
              className="w-full rounded-t bg-primary/55 transition-colors group-hover:bg-primary"
              style={{ height: `${pct}%` }}
            />
          </button>
        )
      })}
    </div>
  )
}

function ChapterRhythmMatrix({
  chapters,
  onSelectChapter,
}: {
  chapters: readonly ChapterRhythmTile[]
  onSelectChapter?: (filePath: string) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="mb-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">
          {t("wb.rhythm.chapterMatrix")}
        </span>
        <div className="flex items-center gap-2">
          <span>{t("wb.rhythm.legendLight")}</span>
          {([1, 2, 3, 4] as const).map((lvl) => (
            <span key={lvl} className={`h-2.5 w-2.5 rounded-sm border ${INTENSITY_CLASSES[lvl]}`} />
          ))}
          <span>{t("wb.rhythm.legendDense")}</span>
          <span className="ml-2 inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-success" />
            {t("wb.rhythm.statePass")}
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-warning" />
            {t("wb.rhythm.stateRepair")}
          </span>
        </div>
      </div>
      <div className="grid grid-cols-6 gap-1.5 @[480px]:grid-cols-10 @[760px]:grid-cols-12">
        {chapters.map((ch) => {
          const dot = gateDotClass(ch.gateState)
          return (
            <button
              key={ch.id}
              type="button"
              data-testid="workbench-rhythm-tile"
              data-chapter={ch.chapterNumber}
              onClick={() => onSelectChapter?.(ch.filePath)}
              title={`${ch.title} · ${ch.words.toLocaleString()} ${t("wb.rhythm.wordsUnit")} · ${gateLabel(ch.gateState, t)}${ch.score !== null ? ` · ${ch.score.toFixed(1)}` : ""}`}
              className={`relative flex h-9 flex-col items-center justify-center rounded-md border text-[11px] font-medium tabular-nums transition-transform hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${INTENSITY_CLASSES[ch.intensity]}`}
            >
              <span>{ch.label}</span>
              <span className="text-[9px] opacity-80">
                {ch.words >= 1000 ? `${(ch.words / 1000).toFixed(1)}k` : ch.words}
              </span>
              {dot ? <span className={`absolute top-1 right-1 h-1.5 w-1.5 rounded-full ${dot}`} /> : null}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function DailyActivityCalendarCard({ data }: { data: WorkbenchRhythmData }) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col justify-between rounded-lg border border-border/80 bg-card/60 p-3 @[720px]:col-span-4">
      <div>
        <div className="mb-2 flex items-center justify-between gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
            <CalendarDays className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            {t("wb.rhythm.dailyCalendar")}
          </span>
          {data.hasDailyActivity ? (
            <span className="tabular-nums text-muted-foreground">
              {data.activeDaysCount} {t("wb.rhythm.activeDaysUnit")}
            </span>
          ) : null}
        </div>
        {data.hasDailyActivity ? (
          <div data-testid="workbench-rhythm-daily-grid" className="grid grid-cols-7 gap-1.5">
            {data.dailyActivity.map((cell) => (
              <div
                key={cell.dateKey}
                title={`${cell.dateKey} · ${cell.count} ${t("wb.rhythm.eventsUnit")}`}
                className={`flex h-7 items-center justify-center rounded border text-[10px] tabular-nums ${DAILY_LEVEL_CLASSES[cell.level]}`}
              >
                {cell.count > 0 ? cell.count : ""}
              </div>
            ))}
          </div>
        ) : (
          <p data-testid="workbench-rhythm-daily-empty" className="py-6 text-center text-xs text-muted-foreground">
            {t("wb.rhythm.dailyEmpty")}
          </p>
        )}
      </div>
      {data.hasDailyActivity ? (
        <p className="mt-2.5 text-[11px] tabular-nums text-muted-foreground">
          {t("wb.rhythm.dailySummary", { count: data.totalEventsIn28Days })}
        </p>
      ) : null}
    </div>
  )
}

export interface WorkbenchRhythmPanelProps {
  readonly projectPath: string
  readonly dataVersion?: number
  readonly initialData?: WorkbenchRhythmData | null
  readonly onSelectChapter?: (filePath: string) => void
}

export function WorkbenchRhythmPanel(props: WorkbenchRhythmPanelProps) {
  const { projectPath, dataVersion = 0, initialData, onSelectChapter } = props
  const { t } = useTranslation()
  const palette = useVisualThemePalette()
  const [mounted, setMounted] = useState(false)
  const [loadedData, setLoadedData] = useState<WorkbenchRhythmData | null>(() =>
    initialData !== undefined ? initialData : (getCachedWorkbenchRhythmSnapshot(projectPath, dataVersion) ?? null),
  )
  const lastProjectPathRef = useRef<string>(projectPath)

  useEffect(() => {
    setMounted(true)
  }, [])

  useEffect(() => {
    if (initialData !== undefined) {
      setLoadedData(initialData)
      lastProjectPathRef.current = projectPath
      return
    }
    const projectChanged = lastProjectPathRef.current !== projectPath
    lastProjectPathRef.current = projectPath
    if (!projectPath || !isTauri()) {
      setLoadedData(null)
      return
    }
    const cachedSnapshot = getCachedWorkbenchRhythmSnapshot(projectPath, dataVersion)
    if (cachedSnapshot !== undefined) {
      setLoadedData(cachedSnapshot)
      return
    }
    if (projectChanged) {
      setLoadedData(null)
    }
    let cancelled = false
    void loadWorkbenchRhythmData(projectPath, { dataVersion })
      .then((next) => {
        if (!cancelled) setLoadedData(next)
      })
      .catch((error: unknown) => {
        logger.warn("[workbench-rhythm]", "loadWorkbenchRhythmData failed", { error: toErrorMessage(error) })
        if (!cancelled) setLoadedData(null)
      })
    return () => {
      cancelled = true
    }
  }, [projectPath, dataVersion, initialData])

  const chartPoints = useMemo<WorkbenchRhythmChartPoint[]>(() => {
    if (!loadedData) return []
    return loadedData.chapters.map((ch) => ({
      chapterLabel: ch.label,
      title: ch.title,
      words: ch.words,
      score: ch.score,
      statusLabel: gateLabel(ch.gateState, t),
    }))
  }, [loadedData, t])

  if (!loadedData || loadedData.totalChapters === 0) return null

  const canRenderChart = mounted && canRenderCanvasCharts()

  return (
    <section
      data-testid="workbench-rhythm-panel"
      className="editorial-paper-sheet mb-5 p-5"
      aria-label={t("wb.rhythm.title")}
    >
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Flame className="h-4 w-4 text-primary" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-foreground">
              {t("wb.rhythm.title")}
            </h2>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("wb.rhythm.subtitle")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
          <span className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-foreground">
            <BookOpen className="h-3 w-3 text-primary" aria-hidden="true" />
            {loadedData.totalBookChapters > loadedData.totalChapters
              ? `${loadedData.totalChapters}/${loadedData.totalBookChapters}`
              : loadedData.totalChapters}{" "}
            {t("wb.rhythm.chaptersUnit")}
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-foreground">
            {loadedData.totalWords.toLocaleString()} {t("wb.rhythm.wordsUnit")}
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-muted-foreground">
            {t("wb.rhythm.avgShort")} {loadedData.avgWords.toLocaleString()}
          </span>
          {loadedData.latestScore !== null ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-1 font-medium text-primary">
              {t("wb.rhythm.scoreLabel")} {loadedData.latestScore.toFixed(1)}
            </span>
          ) : null}
        </div>
      </div>

      <ChapterRhythmMatrix chapters={loadedData.chapters} onSelectChapter={onSelectChapter} />

      <div className="grid grid-cols-1 gap-4 @[720px]:grid-cols-12">
        <div className="@[720px]:col-span-8">
          <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-foreground">
            <Activity className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span>{t("wb.rhythm.pacingWave")}</span>
          </div>
          {canRenderChart ? (
            <Suspense
              fallback={
                <RhythmFallbackBars
                  chapters={loadedData.chapters}
                  maxWords={loadedData.maxWords}
                  onSelectChapter={onSelectChapter}
                />
              }
            >
              <LazyWorkbenchRhythmECharts
                points={chartPoints}
                averageWords={loadedData.avgWords}
                palette={palette}
                unitLabel={t("wb.rhythm.wordsUnit")}
                avgLabel={t("wb.rhythm.avgShort")}
                scoreLabel={t("wb.rhythm.scoreLabel")}
                ariaLabel={t("wb.rhythm.pacingWave")}
                onSelectIndex={(idx) => {
                  const target = loadedData.chapters[idx]
                  if (target) onSelectChapter?.(target.filePath)
                }}
              />
            </Suspense>
          ) : (
            <RhythmFallbackBars
              chapters={loadedData.chapters}
              maxWords={loadedData.maxWords}
              onSelectChapter={onSelectChapter}
            />
          )}
        </div>
        <DailyActivityCalendarCard data={loadedData} />
      </div>
    </section>
  )
}
