import { useState, useCallback, useMemo, useEffect, memo, useRef } from "react"
import { Root as DialogRoot, Content as DialogContent, Title as DialogTitle, Overlay as DialogOverlay } from "@radix-ui/react-dialog"
import { Search, FileText, ImageIcon, X, ArrowUpRight } from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { readFile } from "@/commands/fs"
import type { SearchResult, ImageRef } from "@/lib/search"
import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import { normalizePath } from "@/lib/path-utils"
import { resolveMarkdownImageSrc } from "@/lib/markdown-image-resolver"
import { findRawSourceForImage, imageUrlToAbsolute } from "@/lib/raw-source-resolver"
import { isImeComposing } from "@/lib/keyboard-utils"
import { Pagination } from "@/components/ui/pagination"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { toErrorMessage } from "@/lib/utils"
import {
  SearchHitlAliasToolbar,
  SearchHitlControls,
  useChunkAnnotationHitl,
  type HitlAnnotationTarget,
} from "./search-hitl-controls"
import type { AnnotationPolarity, ChunkAnnotationSummary } from "@/lib/novel/context"

const MAX_HISTORY = 20
// 搜索结果池上限（解除原 20 硬顶）：一次最多取回的候选数，展示层再按 SEARCH_PAGE_SIZE 分页。
const SEARCH_PAGE_TOP_K = 100
const SEARCH_PAGE_SIZE = 20
const CJK_STOP_WORDS_RE = /^[的是了在有和中对们]$/
const STOP_WORDS = new Set([
  "the", "is", "a", "an", "what", "how", "are", "was", "were",
  "do", "does", "did", "be", "been", "being", "have", "has", "had",
  "it", "its", "in", "on", "at", "to", "for", "of", "with", "by",
  "this", "that", "these", "those",
])

function isStopWord(token: string): boolean {
  return STOP_WORDS.has(token) || CJK_STOP_WORDS_RE.test(token)
}

interface NovelSearchUiOptions {
  includeKeyword: boolean
  includeVector: boolean
  includeGraph: boolean
  includeRecentChapters: boolean
  includeCanon: boolean
}

function tokenizeSearchQuery(query: string): string[] {
  const rawTokens = query
    .toLowerCase()
    .split(/[\s,，。！？、；:"''（）()\-_/\\·~～—]+/)
    .filter((token) => token.length > 1)
    .filter((token) => !isStopWord(token))

  const tokens: string[] = []
  for (const token of rawTokens) {
    const hasCjk = /[\u4e00-\u9fff\u3400-\u4dbf]/.test(token)
    if (hasCjk && token.length > 2) {
      const chars = [...token]
      for (let index = 0; index < chars.length - 1; index += 1) {
        tokens.push(chars[index] + chars[index + 1])
      }
      for (const char of chars) {
        if (!isStopWord(char)) tokens.push(char)
      }
    }
    tokens.push(token)
  }

  return [...new Set(tokens)]
}

function shouldUseAdvancedNovelSearch(options: NovelSearchUiOptions): boolean {
  return (
    options.includeVector ||
    options.includeGraph ||
    options.includeRecentChapters ||
    options.includeCanon ||
    !options.includeKeyword
  )
}

async function runWikiPanelSearch(
  projectPath: string,
  query: string,
  options?: { rerank?: boolean; includeVector?: boolean },
): Promise<SearchResult[]> {
  const { searchWiki } = await import("@/lib/search")
  return searchWiki(projectPath, query, {
    topK: SEARCH_PAGE_TOP_K,
    rerank: options?.rerank,
    includeVector: options?.includeVector,
    rerankPurpose: i18n.t("components.search.searchView.rerankPurpose"),
  })
}

async function runNovelPanelSearch(
  projectPath: string,
  query: string,
  options: NovelSearchUiOptions,
): Promise<SearchResult[]> {
  if (
    !options.includeKeyword &&
    !options.includeVector &&
    !options.includeGraph &&
    !options.includeRecentChapters &&
    !options.includeCanon
  ) {
    return []
  }

  if (!shouldUseAdvancedNovelSearch(options)) {
    return runWikiPanelSearch(projectPath, query, { rerank: false, includeVector: false })
  }

  const { searchPlot } = await import("@/lib/novel/context")
  const novelResults = await searchPlot(projectPath, query, options)
  return novelResults.map((result) => ({
    path: result.path,
    title: result.title,
    snippet: result.snippet,
    titleMatch: true,
    score: result.relevance,
    images: [],
  }))
}

function getHistoryKey(projectId: string): string {
  return `niko_buddy_search_history_${projectId}`
}

function loadSearchHistory(projectId: string): string[] {
  try {
    const raw = localStorage.getItem(getHistoryKey(projectId))
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string" && item.length > 0)
    return []
  } catch {
    return []
  }
}

function saveSearchHistory(projectId: string, history: string[]): void {
  try {
    localStorage.setItem(getHistoryKey(projectId), JSON.stringify(history.slice(0, MAX_HISTORY)))
  } catch { /* ignore */ }
}

/**
 * One image hit displayed in the Images section.
 *
 * `sourcePath` is the wiki page that contains this image reference
 * 鈥?clicking the card opens that page (and the page's markdown
 * preview will scroll the user down to the image naturally).
 *
 * `altMatchesQuery` is whether the caption / alt text matches the
 * query. Used only for ordering: caption matches sort first.
 */
interface ImageHit extends ImageRef {
  sourcePath: string
  sourceTitle: string
  altMatchesQuery: boolean
}

interface SearchViewProps {
  onClose?: () => void
  onOpenFile?: (payload: { path: string; scrollImageSrc?: string | null }) => Promise<void> | void
}

async function jumpFromLightboxToSource(
  hit: ImageHit,
  projectPath: string | undefined,
  callbacks: {
    onOpenFile?: SearchViewProps["onOpenFile"]
    onClose?: () => void
    setActiveView: (view: "wiki") => void
    setSearchPanelOpen: (open: boolean) => void
    setPendingScrollImageSrc: (src: string | null) => void
    setSelectedFile: (path: string) => void
    setFileContent: (content: string) => void
    closeLightbox: () => void
  },
): Promise<void> {
  let openPath = hit.sourcePath
  let scrollTarget = hit.url

  if (projectPath) {
    const pp = normalizePath(projectPath)
    const rawPath = await findRawSourceForImage(hit.url, pp)
    if (rawPath) {
      openPath = rawPath
      scrollTarget = imageUrlToAbsolute(scrollTarget, pp)
    } else {
      console.warn(
        `[search:jump] no raw source found for image ${hit.url} — falling back to wiki page`,
      )
    }
  }

  try {
    if (callbacks.onOpenFile) {
      await callbacks.onOpenFile({ path: openPath, scrollImageSrc: scrollTarget })
      return
    }
    const content = await readFile(openPath)
    callbacks.setActiveView("wiki")
    callbacks.setSearchPanelOpen(false)
    callbacks.setPendingScrollImageSrc(scrollTarget)
    callbacks.setSelectedFile(openPath)
    callbacks.setFileContent(content)
    callbacks.closeLightbox()
    callbacks.onClose?.()
  } catch (err) {
    console.error("Failed to jump to source:", err)
  }
}

const NOVEL_SEARCH_FILTER_CHIPS = [
  ["keyword", "includeKeyword"],
  ["vector", "includeVector"],
  ["graph", "includeGraph"],
  ["recentChapters", "includeRecentChapters"],
  ["canon", "includeCanon"],
] as const

function SearchFilterChips({
  searchOpts,
  onToggle,
}: {
  searchOpts: NovelSearchUiOptions
  onToggle: (key: keyof NovelSearchUiOptions) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {NOVEL_SEARCH_FILTER_CHIPS.map(([labelKey, optKey]) => {
        const active = searchOpts[optKey]
        return (
          <button
            key={optKey}
            type="button"
            aria-pressed={active}
            onClick={() => onToggle(optKey)}
            className={`inline-flex min-h-6 items-center rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              active
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground"
            }`}
          >
            {t(`novel.search.${labelKey}`)}
          </button>
        )
      })}
    </div>
  )
}

function SearchEmptyBody({
  searching,
  hasSearched,
  novelMode,
  query,
  t,
}: {
  searching: boolean
  hasSearched: boolean
  novelMode: boolean
  query: string
  t: ReturnType<typeof useTranslation>["t"]
}) {
  if (searching) {
    return (
      <EditorialEmptyState
        className="min-h-0 flex-1 overflow-y-auto"
        icon={<Search className="h-5 w-5 animate-pulse" />}
        title={t("search.searching")}
      />
    )
  }
  if (!hasSearched) {
    return (
      <EditorialEmptyState
        className="min-h-0 flex-1 overflow-y-auto"
        icon={<Search className="h-5 w-5" />}
        title={t("search.pressEnter")}
        description={t(novelMode ? "novel.search.emptyHint" : "search.emptyHint")}
      />
    )
  }
  return (
    <EditorialEmptyState
      className="min-h-0 flex-1 overflow-y-auto"
      icon={<Search className="h-5 w-5" />}
      title={t(novelMode ? "novel.search.noResults" : "search.noResults")}
      description={<span className="font-semibold text-foreground">"{query}"</span>}
    />
  )
}

function computeImageHits(results: SearchResult[], query: string): ImageHit[] {
  if (!query.trim()) return []
  const fallback = query.trim().toLowerCase()
  const seen = new Set<string>()
  const tokens = tokenizeSearchQuery(query)
  const out: ImageHit[] = []
  for (const r of results) {
    for (const img of r.images) {
      if (seen.has(img.url)) continue
      seen.add(img.url)
      const altLower = img.alt.toLowerCase()
      const altMatchesQuery =
        tokens.length > 0 ? tokens.some((t) => altLower.includes(t)) : altLower.includes(fallback)
      out.push({ ...img, sourcePath: r.path, sourceTitle: r.title, altMatchesQuery })
    }
  }
  return out.sort((a, b) => Number(b.altMatchesQuery) - Number(a.altMatchesQuery))
}

function SearchHeaderBar({
  novelMode, query, setQuery, searching, doSearch, onClose, searchOpts, toggleSearchOpt,
}: {
  novelMode: boolean
  query: string
  setQuery: (q: string) => void
  searching: boolean
  doSearch: (q: string) => Promise<void>
  onClose?: () => void
  searchOpts: NovelSearchUiOptions
  toggleSearchOpt: (key: keyof NovelSearchUiOptions) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="shrink-0 border-b border-border/75 bg-card/85 px-4 py-3">
      <h1 className="sr-only">{t(novelMode ? "novel.search.title" : "search.title")}</h1>
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void doSearch(query)
        }}
      >
        <div className="relative flex-1">
          <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <input
            type="text" value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return
              if (e.key === "Enter") {
                e.preventDefault()
                void doSearch(query)
              }
              if (e.key === "Escape") {
                if (query) setQuery("")
                else onClose?.()
              }
            }}
            aria-label={t(novelMode ? "novel.search.placeholder" : "search.placeholder")} placeholder={t(novelMode ? "novel.search.placeholder" : "search.placeholder")}
            autoFocus
            className="w-full rounded-md border bg-background py-2 pl-9 pr-8 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              title={t("common.clear")}
              aria-label={t("common.clear")}
              className="absolute right-1.5 top-1/2 inline-flex min-h-6 min-w-6 -translate-y-1/2 items-center justify-center rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
        <button
          type="submit"
          disabled={searching || !query.trim()}
          className="shrink-0 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t("search.submit")}
        </button>
        {onClose ? (
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            title={t("common.close")}
            className="shrink-0 rounded-md border px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {t("common.close")}
          </button>
        ) : null}
      </form>
      {novelMode && <SearchFilterChips searchOpts={searchOpts} onToggle={toggleSearchOpt} />}
    </div>
  )
}

function SearchResultsPane({
  results, pageResults, page, searchPageCount, setPage, query, imageHits,
  matchingImages, supportingImages, visibleImages, showSupportingImages,
  setShowSupportingImages, setLightbox, hasProject, hitl, handleOpen,
}: {
  results: SearchResult[]
  pageResults: SearchResult[]
  page: number
  searchPageCount: number
  setPage: React.Dispatch<React.SetStateAction<number>>
  query: string
  imageHits: ImageHit[]
  matchingImages: ImageHit[]
  supportingImages: ImageHit[]
  visibleImages: ImageHit[]
  showSupportingImages: boolean
  setShowSupportingImages: React.Dispatch<React.SetStateAction<boolean>>
  setLightbox: (hit: ImageHit) => void
  hasProject: boolean
  hitl: ReturnType<typeof useChunkAnnotationHitl>
  handleOpen: (path: string) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 px-3 pt-3 pb-1 text-xs tabular-nums text-muted-foreground">
        {t("search.pageCount", { count: results.length })}
        {imageHits.length > 0 && (
          <>
            {" · "}
            {t("search.imageMatchCount", { count: matchingImages.length })}
            {supportingImages.length > 0 && ` · ${t("search.supportingImagesHint", { count: supportingImages.length })}`}
          </>
        )}
      </div>
      {visibleImages.length > 0 && (
        <>
          <div className="shrink-0 px-3 pt-1">
            <SectionHeader
              icon={<ImageIcon className="h-3.5 w-3.5" />}
              label={t("search.imagesSection")}
              count={visibleImages.length}
              trailing={
                supportingImages.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => setShowSupportingImages((s) => !s)}
                    aria-label={showSupportingImages ? t("search.hideSupporting") : t("search.showAllPlus", { count: supportingImages.length })}
                    className="text-xs text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
                  >
                    {showSupportingImages ? t("search.hideSupporting") : t("search.showAllPlus", { count: supportingImages.length })}
                  </button>
                ) : null
              }
            />
          </div>
          <div className="max-h-[23rem] shrink-0 overflow-y-auto px-3 pt-2 pb-3">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
              {visibleImages.map((img) => (
                <ImageHitCard key={img.url} hit={img} query={query} onClick={() => setLightbox(img)} />
              ))}
            </div>
          </div>
        </>
      )}
      <div className="shrink-0 px-3 pt-1">
        <SectionHeader
          icon={<FileText className="h-3.5 w-3.5" />}
          label={t("search.pagesSection")}
          count={results.length}
          trailing={
            hasProject ? (
              <SearchHitlAliasToolbar disabled={hitl.saving} statusMessage={hitl.statusMessage} onMergeAlias={hitl.mergeTagAlias} />
            ) : null
          }
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pt-2 pb-3">
        <div className="grid grid-cols-1 gap-2 xl:grid-cols-2">
          {pageResults.map((result) => (
            <SearchResultCard
              key={result.path} result={result} query={query} path={result.path} onOpen={handleOpen}
              annotationSummary={hasProject ? hitl.getSummary(result) : null}
              hitlSaving={hitl.saving} onAnnotate={hasProject ? hitl.annotateResult : undefined}
            />
          ))}
        </div>
      </div>
      <Pagination
        page={page + 1} pageCount={searchPageCount} total={results.length}
        onPrev={() => setPage((p) => Math.max(0, p - 1))}
        onNext={() => setPage((p) => Math.min(searchPageCount - 1, p + 1))}
      />
    </div>
  )
}

export function SearchView({ onClose, onOpenFile }: SearchViewProps) {
  const { t } = useTranslation()
  const novelMode = useWikiStore((s) => s.novelMode)
  const project = useWikiStore((s) => s.project)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setFileContent = useWikiStore((s) => s.setFileContent)
  const setPendingScrollImageSrc = useWikiStore((s) => s.setPendingScrollImageSrc)
  const setSearchPanelOpen = useWikiStore((s) => s.setSearchPanelOpen)
  const setSearchHistory = useWikiStore((s) => s.setSearchHistory)
  const searchTrigger = useWikiStore((s) => s.searchTrigger)
  const setSearchTriggerInStore = useWikiStore((s) => s.setSearchTrigger)

  const [query, setQuery] = useState("")
  const [results, setResults] = useState<SearchResult[]>([])
  const [page, setPage] = useState(0)
  const [searching, setSearching] = useState(false)
  const [hasSearched, setHasSearched] = useState(false)
  const [lightbox, setLightbox] = useState<ImageHit | null>(null)
  const [showSupportingImages, setShowSupportingImages] = useState(false)
  const [searchOpts, setSearchOpts] = useState<NovelSearchUiOptions>({
    includeKeyword: true, includeVector: false, includeGraph: false, includeRecentChapters: false, includeCanon: false,
  })
  // #140.7a: 请求代际守卫，防止切书或连续检索时迟到结果覆盖当前状态
  const searchSeqRef = useRef(0)
  const hitl = useChunkAnnotationHitl(project ? normalizePath(project.path) : null)

  const toggleSearchOpt = useCallback((key: keyof NovelSearchUiOptions) => {
    setSearchOpts((prev) => ({ ...prev, [key]: !prev[key] }))
  }, [])

  // #140.7a: 切换项目时递增代际并清空旧书检索结果与分页
  useEffect(() => {
    searchSeqRef.current += 1
    setResults([])
    setPage(0)
    setHasSearched(false)
    setSearching(false)
    if (project?.id) setLightbox(null)
  }, [project?.id, project?.path])

  useEffect(() => {
    if (!project?.id) return
    const loaded = loadSearchHistory(project.id)
    if (loaded.length > 0) setSearchHistory(loaded)
  }, [project?.id, setSearchHistory])

  const doSearch = useCallback(async (q: string) => {
    if (!project || !q.trim()) {
      searchSeqRef.current += 1
      setResults([])
      setSearching(false)
      return
    }
    const seq = ++searchSeqRef.current
    const capturedProjectId = project.id
    setSearching(true)
    setHasSearched(true)
    const trimmedQuery = q.trim()
    const next = [trimmedQuery, ...useWikiStore.getState().searchHistory.filter((h) => h !== trimmedQuery)].slice(0, MAX_HISTORY)
    saveSearchHistory(project.id, next)
    setSearchHistory(next)
    try {
      const projectPath = normalizePath(project.path)
      const found = novelMode
        ? await runNovelPanelSearch(projectPath, q, searchOpts)
        : await runWikiPanelSearch(projectPath, q, { rerank: true, includeVector: true })
      if (seq !== searchSeqRef.current || useWikiStore.getState().project?.id !== capturedProjectId) return
      setResults(found)
      setPage(0)
    } catch (err) {
      if (seq !== searchSeqRef.current || useWikiStore.getState().project?.id !== capturedProjectId) return
      console.error("[search] failed:", toErrorMessage(err))
      setResults([])
    } finally {
      if (seq === searchSeqRef.current) setSearching(false)
    }
  }, [project, novelMode, searchOpts, setSearchHistory])

  useEffect(() => {
    if (searchTrigger) {
      setQuery(searchTrigger.query)
      void doSearch(searchTrigger.query)
      setSearchTriggerInStore(null)
    }
  }, [searchTrigger, doSearch, setSearchTriggerInStore])

  const imageHits = useMemo(() => computeImageHits(results, query), [results, query])
  const matchingImages = imageHits.filter((h) => h.altMatchesQuery)
  const supportingImages = imageHits.filter((h) => !h.altMatchesQuery)
  const visibleImages = showSupportingImages ? imageHits : matchingImages
  const searchPageCount = Math.max(1, Math.ceil(results.length / SEARCH_PAGE_SIZE))
  const pageResults = results.slice(page * SEARCH_PAGE_SIZE, (page + 1) * SEARCH_PAGE_SIZE)

  const handleOpen = useCallback(async (path: string) => {
    try {
      if (onOpenFile) {
        await onOpenFile({ path })
        return
      }
      const content = await readFile(path)
      setActiveView("wiki")
      setSearchPanelOpen(false)
      setSelectedFile(path)
      setFileContent(content)
      onClose?.()
    } catch (err) {
      console.error("Failed to open search result:", err)
    }
  }, [onClose, onOpenFile, setActiveView, setFileContent, setSearchPanelOpen, setSelectedFile])

  async function handleJumpFromLightbox(hit: ImageHit) {
    await jumpFromLightboxToSource(hit, project?.path, {
      onOpenFile, onClose, setActiveView, setSearchPanelOpen, setPendingScrollImageSrc,
      setSelectedFile, setFileContent, closeLightbox: () => setLightbox(null),
    })
  }

  return (
    <div className="editorial-studio-canvas flex h-full flex-col overflow-hidden">
      <SearchHeaderBar
        novelMode={novelMode} query={query} setQuery={setQuery} searching={searching}
        doSearch={doSearch} onClose={onClose} searchOpts={searchOpts} toggleSearchOpt={toggleSearchOpt}
      />
      {searching || !hasSearched || results.length === 0 ? (
        <SearchEmptyBody searching={searching} hasSearched={hasSearched} novelMode={novelMode} query={query} t={t} />
      ) : (
        <SearchResultsPane
          results={results} pageResults={pageResults} page={page} searchPageCount={searchPageCount}
          setPage={setPage} query={query} imageHits={imageHits} matchingImages={matchingImages}
          supportingImages={supportingImages} visibleImages={visibleImages}
          showSupportingImages={showSupportingImages} setShowSupportingImages={setShowSupportingImages}
          setLightbox={setLightbox} hasProject={Boolean(project)} hitl={hitl} handleOpen={handleOpen}
        />
      )}
      {lightbox && (
        <Lightbox
          hit={lightbox} projectPath={project?.path ?? null}
          onClose={() => setLightbox(null)} onJumpToSource={() => handleJumpFromLightbox(lightbox)}
        />
      )}
    </div>
  )
}

function Lightbox({
  hit,
  projectPath,
  onClose,
  onJumpToSource,
}: {
  hit: ImageHit
  projectPath: string | null
  onClose: () => void
  onJumpToSource: () => void
}) {
  const { t } = useTranslation()
  // TASK-LE-5 (ISS-20260715-001): 迁移到 @radix-ui/react-dialog。
  // Radix 内建：role=dialog/aria-modal、Escape 关闭、focus trap、scroll lock
  // （body data-scroll-locked）、背景 aria-hidden(inert)、点击遮罩关闭。
  // 焦点恢复：渲染期记录打开前的焦点元素，卸载时归还（WCAG 2.4.3/3.2.1）。
  const previouslyFocusedRef = useRef<HTMLElement | null>(null)
  if (previouslyFocusedRef.current === null) {
    previouslyFocusedRef.current = document.activeElement as HTMLElement | null
  }
  useEffect(() => {
    return () => {
      previouslyFocusedRef.current?.focus()
    }
  }, [])

  const src = resolveMarkdownImageSrc(hit.url, projectPath)

  return (
    <DialogRoot
      open
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
    <DialogOverlay asChild>
      <div
        className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm"
        onPointerDown={(e) => {
          // TASK-LE-5: Radix DismissableLayer 在 jsdom 下可能不触发
          // pointerdown outside；直接在 backdrop 上处理 outside click 作为兜底。
          if (e.target === e.currentTarget) onClose()
        }}
      />
    </DialogOverlay>
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      onPointerDown={(e) => {
        // TASK-LE-5: 点击 backdrop（wrapper 本身，非 DialogContent 区域）关闭
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <DialogContent
        asChild
        aria-describedby={undefined}
        aria-modal={true}
        aria-label={hit.alt || t("search.noCaption")}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          ;(event.currentTarget as HTMLElement).focus()
        }}
      >
      <div
        tabIndex={-1}
        className="flex max-h-[90vh] w-[90vw] max-w-4xl flex-col overflow-hidden rounded-lg border bg-background elevation-3 outline-none"
      >
        {/* Header strip 鈥?caption + close button. */}
        <div className="flex items-start justify-between gap-3 border-b px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <DialogTitle asChild>
              <div className={hit.alt ? "line-clamp-3 text-sm leading-snug" : "text-sm italic text-muted-foreground"}>
                {hit.alt || t("search.noCaption")}
              </div>
            </DialogTitle>
            <div className="mt-1 truncate text-xs text-muted-foreground">
              {t("search.fromSource")}{hit.sourceTitle}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Image area 鈥?flex-1 fills, object-contain preserves aspect. */}
        <div className="flex min-h-0 flex-1 items-center justify-center bg-muted/30 p-4">
          <img
            src={src}
            alt={hit.alt || ""}
            className="max-h-full max-w-full object-contain"
          />
        </div>

        {/* Action strip 鈥?single button to jump to source.
         *  Right-aligned so the eye lands on it after reading the
         *  caption (left-to-right). */}
        <div className="flex items-center justify-end gap-2 border-t px-4 py-2.5">
          <button
            type="button"
            onClick={onJumpToSource}
            className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            <ArrowUpRight className="h-3.5 w-3.5" />
            {t("search.jumpToSource")}
          </button>
        </div>
      </div>
      </DialogContent>
    </div>
    </DialogRoot>
  )
}

function SectionHeader({
  icon,
  label,
  count,
  trailing,
}: {
  icon: React.ReactNode
  label: string
  count: number
  trailing?: React.ReactNode
}) {
  return (
    <div className="flex items-center justify-between border-b pb-1">
      <h2 className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {icon}
        {label}
        <span className="tabular-nums text-muted-foreground">({count})</span>
      </h2>
      {trailing}
    </div>
  )
}

const ImageHitCard = memo(
  function ImageHitCard({
    hit,
    query,
    onClick,
  }: {
    hit: ImageHit
    query: string
    onClick: () => void
  }) {
    const { t } = useTranslation()
    const project = useWikiStore((s) => s.project)
    const projectPath = project?.path ?? null
    const src = resolveMarkdownImageSrc(hit.url, projectPath)

    return (
      <button
        type="button"
        onClick={onClick}
        title={hit.alt || hit.sourceTitle}
        className="group flex h-44 flex-col overflow-hidden rounded-lg border bg-background text-left transition-colors hover:bg-accent"
      >
        <div className="h-30 w-full shrink-0 overflow-hidden bg-muted" style={{ height: "7.5rem" }}>
          <img
            src={src}
            alt={hit.alt || ""}
            loading="lazy"
            className="h-full w-full object-cover transition-transform group-hover:scale-105"
            onError={(e) => {
              ;(e.currentTarget as HTMLImageElement).style.opacity = "0"
            }}
          />
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-0.5 p-2">
          {hit.alt ? (
            <div className="line-clamp-2 text-xs leading-snug">
              <HighlightedText text={hit.alt} query={query} />
            </div>
          ) : (
            <div className="text-xs italic text-muted-foreground">{t("search.noCaption")}</div>
          )}
          <div className="mt-auto truncate text-xs text-muted-foreground">
            {hit.sourceTitle}
          </div>
        </div>
      </button>
    )
  },
  (prev, next) => prev.hit.url === next.hit.url && prev.query === next.query,
)

const SearchResultCard = memo(function SearchResultCard({
  result,
  query,
  path,
  onOpen,
  annotationSummary,
  hitlSaving,
  onAnnotate,
}: {
  result: SearchResult
  query: string
  path: string
  onOpen: (path: string) => void
  annotationSummary: ChunkAnnotationSummary | null
  hitlSaving?: boolean
  onAnnotate?: (
    target: HitlAnnotationTarget,
    polarity: AnnotationPolarity,
    options?: { reason?: string; tags?: readonly string[] },
  ) => Promise<void> | void
}) {
  const shortPath = result.path.split("/wiki/").pop()!

  return (
    <div className="w-full rounded-lg border p-3 text-left text-sm transition-colors hover:bg-accent/40">
      <button
        type="button"
        onClick={() => onOpen(path)}
        className="w-full text-left"
      >
        <div className="flex items-start gap-2 mb-1.5">
          <FileText className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          <div className="flex-1 min-w-0">
            <div className="font-medium truncate">
              <HighlightedText text={result.title} query={query} />
            </div>
            <div className="text-xs text-muted-foreground truncate">{shortPath}</div>
          </div>
        </div>
        <p className="text-xs text-muted-foreground line-clamp-2">
          <HighlightedText text={result.snippet} query={query} />
        </p>
      </button>
      {onAnnotate && (
        <SearchHitlControls
          target={result}
          summary={annotationSummary}
          disabled={hitlSaving}
          onAnnotate={onAnnotate}
        />
      )}
    </div>
  )
})

function HighlightedText({ text, query }: { text: string; query: string }) {
  if (!query.trim()) return <>{text}</>

  const tokens = tokenizeSearchQuery(query)
  const patterns = tokens.length > 0 ? tokens : [query.trim()]
  const escapedTokens = patterns.map(escapeRegex).join("|")
  const regex = new RegExp(`(${escapedTokens})`, "gi")
  const parts = text.split(regex)

  return (
    <>
      {parts.map((part, i) =>
        i % 2 !== 0 ? (
          <mark key={`hl-${part.slice(0, 24)}-${i}`} className="rounded bg-warning/30 px-0.5 text-foreground">
            {part}
          </mark>
        ) : (
          <span key={`tx-${part.slice(0, 24)}-${i}`}>{part}</span>
        )
      )}
    </>
  )
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
