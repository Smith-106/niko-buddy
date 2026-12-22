/**
 * bookshelf-view.tsx — 书架视图（拆书作品库只读一览）。
 *
 * 职责：
 * - 读取 `{projectPath}/book-analysis/library.json`（与
 *   `book-analysis/library-store.ts` 的 loadBookLibrary 同契约：
 *   文件缺失/空/坏一律回诚实空态，不抛错）；
 * - 作品卡片列表（书名/作者/章节数/字数/状态），点击选中；
 * - 「继续创作 / 打开分析」选中作品并跳到拆书分析视图。
 *
 * 边界：
 * - 只读装载，不写 library.json；
 * - 选中态走 `useBookAnalysisStore.setSelectedLibraryBookId`，
 *   视图跳转走 `useWikiStore.setActiveView("bookAnalysis")`（仿 director-view 写法）。
 *
 * Barrel 缺口已解决（BGH-20261019 m6）：`loadBookLibrary` 与类型经 barrel 复用，
 * 文件直读解析器已删除；展示类型仍为本地投影子集（字段收窄，非契约复刻）。
 *
 * @license MIT © Niko Buddy
 */

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { BookOpen, Loader2 } from "lucide-react"
import { ReportPage, ReportSection } from "./report-page"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { loadBookLibrary } from "@/lib/novel/book-analysis"
import type { BookLibraryEntry } from "@/lib/novel/character"
import { useBookAnalysisStore } from "@/stores/book-analysis-store"
import { useWikiStore } from "@/stores/wiki-store"

/**
 * 书架条目（MINOR-3：改为 `Pick<BookLibraryEntry>` 绑定真源字段，改名即爆；
 * 展示子集——`BookLibraryEntry` 的其余字段（sourcePath/contentHash/统计时间戳等）本页不渲染）。
 */
export type BookshelfEntry = Pick<
  BookLibraryEntry,
  "bookId" | "title" | "author" | "totalChapters" | "totalWords" | "status"
>

export interface BookshelfViewProps {
  readonly projectPath: string
}

const STATUS_LABEL_KEY: Record<BookshelfEntry["status"], string> = {
  completed: "components.novelB.bookshelfView.statusCompleted",
  partial: "components.novelB.bookshelfView.statusPartial",
  error: "components.novelB.bookshelfView.statusError",
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function toBookshelfEntry(raw: unknown): BookshelfEntry | null {
  if (!isRecord(raw)) return null
  const { bookId, title, author, totalChapters, totalWords, status } = raw
  if (typeof bookId !== "string" || bookId.length === 0) return null
  if (typeof title !== "string" || title.length === 0) return null
  if (typeof totalChapters !== "number" || typeof totalWords !== "number") return null
  // MINOR-3：章节数/字数为非负整数（NaN/Infinity/负数/小数一律丢弃，不渲染脏卡）。
  if (!Number.isInteger(totalChapters) || totalChapters < 0) return null
  if (!Number.isInteger(totalWords) || totalWords < 0) return null
  if (status !== "completed" && status !== "partial" && status !== "error") return null
  if (author !== undefined && typeof author !== "string") return null
  const entry: BookshelfEntry = {
    bookId,
    title,
    totalChapters,
    totalWords,
    status,
  }
  return author ? { ...entry, author } : entry
}

/**
 * 书架装载（复用 `loadBookLibrary` 真源：空/坏回空数组，不抛错；
 * 再经 `toBookshelfEntry` 投影为展示子集。BGH-20261019 m6：直读解析器已删除）。
 */
export async function loadBookshelfEntries(projectPath: string): Promise<BookshelfEntry[]> {
  const library = await loadBookLibrary(projectPath)
  const entries: BookshelfEntry[] = []
  for (const item of library.entries) {
    const entry = toBookshelfEntry(item)
    if (entry) entries.push(entry)
  }
  return entries
}

export function BookshelfView({ projectPath }: BookshelfViewProps) {
  const { t } = useTranslation()
  const [entries, setEntries] = useState<readonly BookshelfEntry[] | null>(null)
  const selectedBookId = useBookAnalysisStore((state) => state.selectedLibraryBookId)
  const setSelectedLibraryBookId = useBookAnalysisStore((state) => state.setSelectedLibraryBookId)
  const setActiveView = useWikiStore((state) => state.setActiveView)

  useEffect(() => {
    if (!projectPath) {
      setEntries([])
      return
    }
    let cancelled = false
    setEntries(null)
    void loadBookshelfEntries(projectPath).then((next) => {
      if (!cancelled) setEntries(next)
    })
    return () => {
      cancelled = true
    }
  }, [projectPath])

  const openInAnalysis = (bookId: string) => {
    setSelectedLibraryBookId(bookId)
    setActiveView("bookAnalysis")
  }

  return (
    <ReportPage
      testId="bookshelf-view"
      title={t("components.novelB.bookshelfView.title")}
      description={t("components.novelB.bookshelfView.description")}
      actions={
        <div className="flex items-center gap-2">
          {entries !== null && entries.length > 0 ? (
            <span className="text-xs text-muted-foreground">{t("components.novelB.bookshelfView.totalWorks", { count: entries.length })}</span>
          ) : null}
          <button
            type="button"
            data-testid="bookshelf-open-library-view"
            onClick={() => setActiveView("bookAnalysis")}
            className="rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t("components.novelB.bookshelfView.openLibraryView")}
          </button>
        </div>
      }
    >
      {entries === null ? (
        <EditorialEmptyState
          className="flex-1"
          icon={<Loader2 className="h-5 w-5 animate-spin" />}
          title={t("components.novelB.bookshelfView.loading")}
        />
      ) : entries.length === 0 ? (
        <EditorialEmptyState
          testId="bookshelf-empty"
          className="flex-1"
          icon={<BookOpen className="h-5 w-5" />}
          title={t("components.novelB.bookshelfView.emptyTitle")}
          description={t("components.novelB.bookshelfView.emptyDescription")}
          primaryAction={{
            label: t("components.novelB.bookshelfView.emptyAction"),
            onClick: () => setActiveView("bookAnalysis"),
            testId: "bookshelf-empty-cta",
          }}
        />
      ) : (
        <>
        <ReportSection title={t("components.novelB.bookshelfView.nextStepTitle")}>
          <p className="text-base font-semibold">{t("components.novelB.bookshelfView.nextStepHint")}</p>
        </ReportSection>
        <ul data-testid="bookshelf-list" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {entries.map((entry) => {
            const selected = entry.bookId === selectedBookId
            return (
              <li
                key={entry.bookId}
                data-testid={`bookshelf-card-${entry.bookId}`}
                className={`flex h-full flex-col justify-between rounded-2xl border p-4 transition-colors ${
                  selected ? "border-primary bg-primary/10" : "border-border/75 bg-card"
                }`}
              >
                <button
                  type="button"
                  data-testid={`bookshelf-select-${entry.bookId}`}
                  aria-pressed={selected}
                  onClick={() => setSelectedLibraryBookId(entry.bookId)}
                  className="w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    {entry.title}
                    {selected ? <span className="text-xs text-primary">{t("components.novelB.bookshelfView.selectedBadge")}</span> : null}
                  </span>
                  {entry.author ? (
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {entry.author}
                    </span>
                  ) : null}
                  <span className="mt-1 block text-xs tabular-nums text-muted-foreground">
                    {t("components.novelB.bookshelfView.cardStats", {
                      chapters: entry.totalChapters,
                      words: entry.totalWords,
                      status: t(STATUS_LABEL_KEY[entry.status]),
                    })}
                  </span>
                </button>
                <span className="mt-3 flex gap-2">
                  <button
                    type="button"
                    data-testid={`bookshelf-open-analysis-${entry.bookId}`}
                    onClick={() => openInAnalysis(entry.bookId)}
                    className="rounded-full border border-border/75 bg-background px-3 py-1 text-xs font-semibold text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {t("components.novelB.bookshelfView.openAnalysis")}
                  </button>
                </span>
              </li>
            )
          })}
        </ul>
        </>
      )}
    </ReportPage>
  )
}
