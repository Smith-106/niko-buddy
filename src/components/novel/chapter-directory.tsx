import { memo, useCallback, useEffect, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import { BookText, CircleAlert, Loader2 } from "lucide-react"
import { fileExists, readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { countChapterBodyWords } from "@/lib/chapter-word-count"
import { findChapterFileByNumber, isRichChapterTitle, listSnapshots, loadSnapshot, resolveChapterTitle } from "@/lib/novel/chapter"
import { parseVolumeMeta } from "@/lib/novel/director"
import type { ChapterSnapshot } from "@/lib/novel/chapter"
import type { VolumeMeta } from "@/lib/novel/director"
import { searchWiki } from "@/lib/search"
import { parseFrontmatter } from "@/lib/frontmatter"
import { useWikiStore } from "@/stores/wiki-store"
import { cn, logger, toErrorMessage } from "@/lib/utils"

/**
 * 章节目录条目的三列来源（grok 计划审查要求：多源只读拼接，缺列显式标注暂无，禁止另建章节索引）：
 * - 章号：`.novel/snapshots/*.snapshot.json` 的文件名（listSnapshots）
 * - 标题：快照里的富标题优先；没有则用正文 frontmatter / H1（resolveChapterTitle）。两边都没有才标暂无
 * - 字数：正文文件按 countChapterBodyWords 现算（读不到 → 暂无）
 * 本组件不写任何文件，不新增真源，不支持拖拽排序（只读表）。
 */

function filenameTitle(filePath: string | null | undefined): string {
  if (!filePath) return ""
  const stem = (filePath.split(/[/\\]/).pop() ?? "").replace(/\.md$/i, "").trim()
  return stem && isRichChapterTitle(stem) ? stem : ""
}

/** 目录标题：快照富标题优先，否则从已读正文解析，再不行用带章名的文件名。 */
export function chapterDirectoryTitle(
  snapshotTitle: string | null | undefined,
  fileContent: string | null | undefined,
  filePath: string | null | undefined,
): string | null {
  const snapshot = snapshotTitle?.trim() ?? ""
  if (snapshot && isRichChapterTitle(snapshot)) return snapshot
  const fallback = filenameTitle(filePath)
  if (fileContent && fileContent.trim()) {
    const resolved = resolveChapterTitle(fileContent, snapshot || fallback).trim()
    if (resolved) return resolved
  }
  if (snapshot) return snapshot
  return fallback || null
}

export interface ChapterDirectoryRow {
  chapterNumber: number
  /** 负数条目 = 大纲快照（outline-00N），与正文章节区分展示。 */
  isOutline: boolean
  title: string | null
  wordCount: number | null
  /** 能定位到正文文件时才可点开。 */
  filePath: string | null
}

export interface VolumeGroup {
  /** null = 未落入任何卷区间。 */
  meta: VolumeMeta | null
  rows: ChapterDirectoryRow[]
}

export interface ChapterDirectoryData {
  outlines: ChapterDirectoryRow[]
  volumes: VolumeGroup[]
}

export type ChapterDirectoryLoader = (projectPath: string) => Promise<ChapterDirectoryData>

const CHAPTER_DIRECTORY_CONCURRENCY = 12

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.min(Math.max(1, limit), items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex
        nextIndex += 1
        results[currentIndex] = await worker(items[currentIndex], currentIndex)
      }
    }),
  )
  return results
}

/** 一次搜索捞取全部分卷页（失败 → 空数组降级为未分组平铺）。 */
async function loadVolumeMetas(projectPath: string): Promise<VolumeMeta[]> {
  try {
    const hits = await searchWiki(projectPath, i18n.t("components.novelB.chapterDirectory.volumeSearchQuery"))
    const volumeSlice = hits.slice(0, 24)
    const volumeContents = await mapWithConcurrency(
      volumeSlice,
      CHAPTER_DIRECTORY_CONCURRENCY,
      (h) => readFile(h.path).then(
        (content) => ({ ok: true as const, content }),
        (err) => { logger.warn("ChapterDirectory", "read volume file failed", { path: h.path, error: toErrorMessage(err) }); return { ok: false as const, content: "" } },
      ),
    )
    const metas: VolumeMeta[] = []
    for (let volumeIndex = 0; volumeIndex < volumeSlice.length; volumeIndex += 1) {
      const read = volumeContents[volumeIndex]
      if (!read.ok) continue
      try {
        const { frontmatter } = parseFrontmatter(read.content)
        const meta = frontmatter ? parseVolumeMeta(frontmatter as Record<string, unknown>) : null
        if (meta) metas.push(meta)
      } catch (err) {
        logger.warn("ChapterDirectory", "parse volume frontmatter failed", { error: toErrorMessage(err) })
      }
    }
    return metas.sort((a, b) => a.volumeNumber - b.volumeNumber)
  } catch (err) {
    logger.warn("ChapterDirectory", "loadVolumeMetas failed", { error: toErrorMessage(err) }); return []
  }
}

/** 纯函数：大纲轨分离 + 正文按卷区间分组（区间外 → 未分卷组）。 */
export function groupRowsByVolume(rows: ChapterDirectoryRow[], volumes: VolumeMeta[]): ChapterDirectoryData {
  const outlines = rows.filter((r) => r.isOutline)
  const groups: VolumeGroup[] = volumes.map((meta) => ({ meta, rows: [] }))
  const ungrouped: ChapterDirectoryRow[] = []
  for (const row of rows) {
    if (row.isOutline) continue
    const hit = volumes.findIndex(
      (m) =>
        m.chapterRangeStart !== undefined &&
        m.chapterRangeEnd !== undefined &&
        row.chapterNumber >= m.chapterRangeStart &&
        row.chapterNumber <= m.chapterRangeEnd,
    )
    if (hit >= 0) groups[hit].rows.push(row)
    else ungrouped.push(row)
  }
  const volumesOut = groups.filter((g) => g.rows.length > 0)
  if (ungrouped.length > 0) volumesOut.push({ meta: null, rows: ungrouped })
  return { outlines, volumes: volumesOut }
}

/** 默认装载：快照目录 + 正文文件 + 卷元数据，全部只读，受控并发且逐行容错。 */
export const loadChapterDirectory: ChapterDirectoryLoader = async (projectPath) => {
  // failLoud：目录不存在 → 空态；权限/IO 失败必须进错误态，不得伪装成「暂无章节」。
  const numbers = await listSnapshots(projectPath, { failLoud: true })
  const rows = await mapWithConcurrency(
    numbers,
    CHAPTER_DIRECTORY_CONCURRENCY,
    async (chapterNumber): Promise<ChapterDirectoryRow> => {
      const isOutline = chapterNumber < 0
      const [snapshot, filePath] = await Promise.all([
        loadSnapshot(projectPath, chapterNumber).catch((err) => {
          logger.warn("ChapterDirectory", "loadSnapshot failed", { chapterNumber, error: toErrorMessage(err) })
          return null as ChapterSnapshot | null
        }),
        findChapterFileByNumber(projectPath, chapterNumber).catch((err) => {
          logger.warn("ChapterDirectory", "findChapterFileByNumber failed", { chapterNumber, error: toErrorMessage(err) })
          return null as string | null
        }),
      ])
      let wordCount: number | null = null
      let fileContent: string | null = null
      if (filePath) {
        try {
          const exists = await fileExists(filePath)
          if (exists) {
            fileContent = await readFile(filePath)
            wordCount = countChapterBodyWords(fileContent)
          }
        } catch (err) {
          logger.warn("ChapterDirectory", "read chapter wordCount failed", { chapterNumber, error: toErrorMessage(err) }); wordCount = null; fileContent = null
        }
      }
      const title = chapterDirectoryTitle(snapshot?.chapterTitle, fileContent, filePath)
      return { chapterNumber, isOutline, title, wordCount, filePath }
    },
  )
  const metas = await loadVolumeMetas(projectPath)
  return groupRowsByVolume(rows, metas)
}

export interface ChapterDirectoryProps {
  /** 测试注入（缺省走真实快照读取）。路径一律取 store 里的 project.path。 */
  loader?: ChapterDirectoryLoader
}

type DirectoryTranslate = ReturnType<typeof useTranslation>["t"]

const ChapterDirectoryRowItem = memo(function ChapterDirectoryRowItem({
  row,
  onOpen,
  t,
}: {
  row: ChapterDirectoryRow
  onOpen: (filePath: string | null) => void
  t: DirectoryTranslate
}) {
  return (
    <tr
      data-testid={`chapter-directory-row-${row.chapterNumber}`}
      className={cn("border-t border-border/50", row.filePath ? "hover:bg-muted/40" : "opacity-60")}
      onClick={() => onOpen(row.filePath)}
    >
      <td className="py-1 pr-2 tabular-nums">
        {row.isOutline ? t("novel.chapterDirectory.outline") : Math.abs(row.chapterNumber)}
      </td>
      <td
        className="max-w-40 truncate py-1 pr-2"
        title={row.title ?? undefined}
        data-testid={`chapter-directory-title-${row.chapterNumber}`}
      >
        {row.title ?? t("novel.chapterDirectory.na")}
      </td>
      <td className="py-1 pr-2 tabular-nums" data-testid={`chapter-directory-words-${row.chapterNumber}`}>
        {row.wordCount === null ? t("novel.chapterDirectory.na") : row.wordCount}
      </td>
    </tr>
  )
})

const ChapterDirectorySection = memo(function ChapterDirectorySection({
  testId,
  summary,
  rows,
  defaultOpen,
  onOpen,
  t,
}: {
  testId: string
  summary: string
  rows: ChapterDirectoryRow[]
  defaultOpen?: boolean
  onOpen: (filePath: string | null) => void
  t: DirectoryTranslate
}) {
  return (
    <details open={defaultOpen} data-testid={testId}>
      <summary className="cursor-pointer text-xs font-medium">{summary}</summary>
      <table className="w-full text-left text-xs">
        <thead className="text-muted-foreground">
          <tr>
            <th className="py-1 pr-2 font-normal">{t("novel.chapterDirectory.colChapter")}</th>
            <th className="py-1 pr-2 font-normal">{t("novel.chapterDirectory.colTitle")}</th>
            <th className="py-1 pr-2 font-normal">{t("novel.chapterDirectory.colWords")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <ChapterDirectoryRowItem
              key={`${row.isOutline ? "outline" : "chapter"}-${row.chapterNumber}`}
              row={row}
              onOpen={onOpen}
              t={t}
            />
          ))}
        </tbody>
      </table>
    </details>
  )
})

export function ChapterDirectory({ loader = loadChapterDirectory }: ChapterDirectoryProps) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const [data, setData] = useState<ChapterDirectoryData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const projectPath = project ? normalizePath(project.path) : null
  const total = useMemo(
    () => (data ? data.outlines.length + data.volumes.reduce((n, g) => n + g.rows.length, 0) : 0),
    [data],
  )
  const handleRetry = useCallback(() => bumpDataVersion(), [bumpDataVersion])

  useEffect(() => {
    if (!projectPath) {
      setData(null)
      setLoading(false)
      setError(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    void loader(projectPath)
      .then((next) => {
        if (cancelled) return
        setData(next)
      })
      .catch((err: unknown) => {
        logger.warn("ChapterDirectory", "load chapter directory failed", { error: toErrorMessage(err) })
        if (cancelled) return
        setData(null)
        setError(toErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [loader, projectPath, dataVersion])

  const handleOpen = useCallback(
    (filePath: string | null) => {
      if (!filePath) return
      setSelectedFile(filePath)
    },
    [setSelectedFile],
  )

  return (
    <div className="flex h-full flex-col gap-2 overflow-y-auto p-3" data-testid="chapter-directory">
      <div className="flex items-center gap-2">
        <BookText className="h-4 w-4 shrink-0 text-muted-foreground" />
        <h2 className="text-sm font-semibold">{t("novel.chapterDirectory.title")}</h2>
      </div>

      {!projectPath ? (
        <p className="text-xs text-muted-foreground" data-testid="chapter-directory-no-project">
          {t("novel.chapterDirectory.noProject")}
        </p>
      ) : loading ? (
        <p className="flex items-center gap-1 text-xs text-muted-foreground" data-testid="chapter-directory-loading">
          <Loader2 className="h-3 w-3 animate-spin" />
          …
        </p>
      ) : error ? (
        <div className="flex items-center gap-2 text-xs text-destructive" data-testid="chapter-directory-error">
          <CircleAlert className="h-3 w-3 shrink-0" />
          <span className="min-w-0 flex-1 break-all">
            {t("novel.chapterDirectory.loadFailed")}: {error}
          </span>
          {/* UX-G3-D3-03: 错误态此前无恢复入口，用户只能重进面板碰运气。重试复用装载器（dataVersion 触发重载）。 */}
          <button
            type="button"
            data-testid="chapter-directory-retry"
            onClick={handleRetry}
            className="shrink-0 rounded border border-destructive/40 px-2 py-0.5 text-xs hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t("common.retry")}
          </button>
        </div>
      ) : !data || total === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="chapter-directory-empty">
          {t("novel.chapterDirectory.empty")}
        </p>
      ) : (
        <>
          <p className="text-xs text-muted-foreground" data-testid="chapter-directory-total">
            {t("novel.chapterDirectory.total", { count: total })}
          </p>
          {data.outlines.length > 0 && (
            <ChapterDirectorySection
              testId="chapter-directory-outline-track"
              summary={t("components.novelB.chapterDirectory.outlineTrackSummary", { count: data.outlines.length })}
              rows={data.outlines}
              defaultOpen
              onOpen={handleOpen}
              t={t}
            />
          )}
          {data.volumes.map((g) => (
            <ChapterDirectorySection
              key={g.meta ? `volume-${g.meta.volumeNumber}` : "volume-ungrouped"}
              testId={
                g.meta ? `chapter-directory-volume-${g.meta.volumeNumber}` : "chapter-directory-volume-ungrouped"
              }
              summary={
                g.meta
                  ? t("components.novelB.chapterDirectory.volumeSummary", { volumeNumber: g.meta.volumeNumber, title: g.meta.title, count: g.rows.length })
                  : t("components.novelB.chapterDirectory.ungroupedSummary", { count: g.rows.length })
              }
              rows={g.rows}
              onOpen={handleOpen}
              t={t}
            />
          ))}
          <p className="text-xs text-muted-foreground" data-testid="chapter-directory-hint">
            {t("novel.chapterDirectory.hint")}
          </p>
        </>
      )}
    </div>
  )
}
