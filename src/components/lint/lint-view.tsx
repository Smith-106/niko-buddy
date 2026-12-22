import { useState, useCallback, useMemo, useEffect } from "react"
import i18n from "@/i18n"
import {
  Link2Off,
  Unlink,
  ArrowUpRight,
  AlertTriangle,
  Info,
  RefreshCw,
  CheckCircle2,
  BrainCircuit,
  Wrench,
  Trash2,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { StatusChip } from "@/components/ui/status-visuals"
import { useWikiStore } from "@/stores/wiki-store"
import { useReviewStore } from "@/stores/review-store"
import { runStructuralLint, runSemanticLint, type LintResult } from "@/lib/lint"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { readFile, writeFileAtomic, listDirectory } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { useTranslation } from "react-i18next"
import { parseFrontmatter } from "@/lib/frontmatter"
import { parseChapterMeta } from "@/lib/novel/chapter"
import { persistRevisionFeedbackForChapter, pickRevisionFeedbackFromLintResults, deleteGenerationHistoryEntry, listGenerationHistory, saveGenerationHistoryEntry } from "@/lib/novel/review"
import type { GenerationHistoryEntry } from "@/lib/novel/review"
import { Pagination, PAGINATION_PAGE_SIZE } from "@/components/ui/pagination"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { toErrorMessage } from "@/lib/utils"
import { requestConfirm } from "@/lib/confirm-dialog"

type LintTranslateFn = (key: string, opts?: Record<string, unknown>) => string
type LintTypeConfig = Record<string, { icon: typeof AlertTriangle; label: string }>

async function applyLintIssueFix(params: {
  pp: string
  result: LintResult
  index: number
  setResults: (next: LintResult[] | ((prev: LintResult[]) => LintResult[])) => void
  t: LintTranslateFn
}) {
  const { pp, result, index, setResults, t } = params
  switch (result.type) {
    case "orphan": {
      const indexPath = `${pp}/wiki/index.md`
      let indexContent = ""
      try {
        indexContent = await readFile(indexPath)
      } catch {
        indexContent = i18n.t("lint.indexFallbackTitle") + "\n"
      }
      const pageName = result.page.replace(".md", "").replace(/^.*\//, "")
      const entry = `- [[${pageName}]]`
      if (!indexContent.includes(entry)) {
        indexContent = indexContent.trimEnd() + "\n" + entry + "\n"
        await writeFileAtomic(indexPath, indexContent)
      }
      setResults((prev) => prev.filter((_, i) => i !== index))
      break
    }
    case "broken-link": {
      const pagePath = `${pp}/wiki/${result.page}`
      useReviewStore.getState().addItem({
        type: "confirm",
        title: t("lint.fixBrokenLink", { page: result.page }),
        description: result.detail,
        affectedPages: [result.page],
        options: [
          { label: t("lint.openEdit"), action: `open:${result.page}` },
          { label: t("lint.deletePage"), action: `delete:${pagePath}` },
          { label: t("lint.reviewFallbacks.skipActionLabel"), action: "Skip" },
        ],
      })
      setResults((prev) => prev.filter((_, i) => i !== index))
      break
    }
    case "no-outlinks": {
      useReviewStore.getState().addItem({
        type: "suggestion",
        title: t("lint.addCrossRefs", { page: result.page }),
        description: t("lint.addCrossRefsDescription"),
        affectedPages: [result.page],
        options: [
          { label: t("lint.openEdit"), action: `open:${result.page}` },
          { label: t("lint.reviewFallbacks.skipActionLabel"), action: "Skip" },
        ],
      })
      setResults((prev) => prev.filter((_, i) => i !== index))
      break
    }
    default: {
      useReviewStore.getState().addItem({
        type: "confirm",
        title: result.detail.slice(0, 80).trim() || t("lint.reviewFallbacks.semanticTitleFallback"),
        description: result.detail,
        affectedPages: result.affectedPages ?? [result.page],
        options: [
          { label: t("lint.openEdit"), action: `open:${result.page}` },
          { label: t("lint.reviewFallbacks.skipActionLabel"), action: "Skip" },
        ],
      })
      setResults((prev) => prev.filter((_, i) => i !== index))
      break
    }
  }
}

async function executeLintRun(params: {
  projectPath: string
  llmConfig: ReturnType<typeof useWikiStore.getState>["llmConfig"]
  runSemantic: boolean
  fileContent: string
  novelMode: boolean
  selectedFile: string | null
  t: LintTranslateFn
  loadHistory: () => Promise<void>
  setLintRun: ReturnType<typeof useWikiStore.getState>["setLintRun"]
}) {
  const { projectPath, llmConfig, runSemantic, fileContent, novelMode, selectedFile, t, loadHistory, setLintRun } =
    params
  const pp = normalizePath(projectPath)
  const parsed = parseFrontmatter(fileContent)
  const meta = parsed.frontmatter ? parseChapterMeta(parsed.frontmatter as Record<string, unknown>) : null
  const runId = `${Date.now()}-${Math.random()}`
  setLintRun({ runId, projectPath, filePath: selectedFile ?? undefined, running: true, hasRun: false, results: [] })
  try {
    const structural = await runStructuralLint(pp)
    let all = structural
    if (runSemantic && hasUsableLlm(llmConfig)) {
      const semantic = await runSemanticLint(pp, llmConfig, {
        chapterContent: novelMode && selectedFile ? fileContent : undefined,
        chapterNumber: meta?.chapterNumber,
      })
      all = [...structural, ...semantic]
    }
    useWikiStore.getState().finishLintRun(runId, { running: true, hasRun: true, results: all, error: undefined })
    if (novelMode) {
      await saveGenerationHistoryEntry(projectPath, {
        kind: "lint",
        title: meta?.chapterNumber
          ? t("novel.lint.historyEntryTitle", { chapter: meta.chapterNumber })
          : t("novel.lint.historyEntryTitleNoChapter"),
        chapterNumber: meta?.chapterNumber,
        sourcePath: selectedFile ?? undefined,
        results: all,
      })
      await loadHistory()
    }
    if (novelMode && meta?.chapterNumber) {
      await persistRevisionFeedbackForChapter(
        projectPath,
        meta.chapterNumber,
        "lint",
        pickRevisionFeedbackFromLintResults(all),
      )
    }
  } catch (err) {
    console.error("[LintView] Failed to run lint check:", toErrorMessage(err))
    useWikiStore.getState().finishLintRun(runId, { running: false, hasRun: true, error: t("lint.messages.runFailed") })
  } finally {
    const current = useWikiStore.getState().lintRun
    if (current?.runId === runId) {
      useWikiStore.getState().finishLintRun(runId, {
        running: false,
        hasRun: current.hasRun,
        results: current.results,
      })
    }
  }
}

function LintResultsBody(props: {
  error?: string
  hasRun: boolean
  novelMode: boolean
  results: LintResult[]
  warnings: LintResult[]
  infos: LintResult[]
  fixingId: string | null
  typeConfig: LintTypeConfig
  onOpenPage: (page: string) => void
  onFix: (result: LintResult, index: number) => void
  onDeleteOrphan: (result: LintResult, index: number) => void
  t: LintTranslateFn
}) {
  const { error, hasRun, novelMode, results, warnings, infos, fixingId, typeConfig, t } = props
  return (
    <>
      {error && (
        <div className="m-3 flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {!hasRun ? (
        <EditorialEmptyState
          className="min-h-full flex-1"
          icon={<CheckCircle2 className="h-5 w-5 text-muted-foreground" />}
          title={t(novelMode ? "novel.lint.runLintHint" : "lint.runLintHint")}
          description={t("lint.runLintDescription")}
        />
      ) : results.length === 0 ? (
        <EditorialEmptyState
          className="min-h-full flex-1"
          icon={<CheckCircle2 className="h-5 w-5 text-success-foreground" />}
          title={<span className="text-success-foreground">{t(novelMode ? "novel.lint.allClear" : "lint.allClear")}</span>}
          description={t("lint.noIssues")}
        />
      ) : (
        <div className="flex flex-col gap-2 p-3">
          <div className="flex flex-wrap gap-1" data-testid="lint-type-chips">
            {(["orphan", "broken-link", "no-outlinks", "semantic"] as const).map((key) => {
              const count = results.filter((result) => result.type === key).length
              if (count === 0) return null
              return (
                <StatusChip
                  key={key}
                  tone={key === "semantic" ? "info" : "warning"}
                  label={`${typeConfig[key].label} ${count}`}
                />
              )
            })}
          </div>
          {warnings.length > 0 && (
            <>
              <SectionHeader icon={AlertTriangle} label={t("lint.warnings")} count={warnings.length} color="text-warning-foreground" t={t} />
              <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2 2xl:grid-cols-3">
                {warnings.map((result, i) => (
                  <LintCard
                    key={`warn-${i}`}
                    result={result}
                    index={i}
                    fixing={fixingId === `${result.type}-${i}`}
                    onOpenPage={props.onOpenPage}
                    onFix={props.onFix}
                    onDelete={result.type === "orphan" ? props.onDeleteOrphan : undefined}
                    typeConfig={typeConfig}
                    t={t}
                  />
                ))}
              </div>
            </>
          )}
          {infos.length > 0 && (
            <>
              <SectionHeader icon={Info} label={t("lint.info")} count={infos.length} color="text-info-foreground" t={t} />
              <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2 2xl:grid-cols-3">
                {infos.map((result, i) => {
                  const realIndex = warnings.length + i
                  return (
                    <LintCard
                      key={`info-${i}`}
                      result={result}
                      index={realIndex}
                      fixing={fixingId === `${result.type}-${realIndex}`}
                      onOpenPage={props.onOpenPage}
                      onFix={props.onFix}
                      onDelete={result.type === "orphan" ? props.onDeleteOrphan : undefined}
                      typeConfig={typeConfig}
                      t={t}
                    />
                  )
                })}
              </div>
            </>
          )}
        </div>
      )}
    </>
  )
}

function LintHistorySection(props: {
  history: GenerationHistoryEntry[]
  historyPage: number
  historyPageCount: number
  visibleHistory: GenerationHistoryEntry[]
  expandedHistoryId: string | null
  onToggleExpand: (id: string | null) => void
  onDeleteHistory: (entry: GenerationHistoryEntry) => Promise<void>
  onPrevPage: () => void
  onNextPage: () => void
  t: LintTranslateFn
}) {
  const { history, historyPage, historyPageCount, visibleHistory, expandedHistoryId, t } = props
  return (
    <div className="border-t p-3">
      <div className="mb-2 text-xs font-semibold text-muted-foreground">{t("novel.lint.historyTitle")}</div>
      <div className="grid grid-cols-1 gap-2 lg:grid-cols-2 2xl:grid-cols-3">
        {visibleHistory.map((entry) => {
          const entryResults = entry.results as LintResult[]
          const warningCount = entryResults.filter((result) => result.severity === "warning").length
          const infoCount = entryResults.filter((result) => result.severity === "info").length
          const expanded = expandedHistoryId === entry.id
          return (
            <div key={entry.id} className="rounded-md border p-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  className="min-w-0 flex-1 text-left font-medium hover:text-primary"
                  onClick={() => props.onToggleExpand(expanded ? null : entry.id)}
                >
                  <span className="block truncate">{entry.title}</span>
                  <span className="text-muted-foreground">
                    {entry.createdAt.slice(0, 10)} · {t("novel.lint.historySummary", { warnings: warningCount, infos: infoCount })}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => void props.onDeleteHistory(entry)}
                  className="shrink-0 text-xs text-muted-foreground hover:text-destructive"
                >
                  {t("novel.history.delete")}
                </button>
              </div>
              {expanded && (
                <div className="mt-2 space-y-1 border-t pt-2">
                  {entryResults.length === 0 ? (
                    <p className="text-muted-foreground">{t("novel.history.emptyResult")}</p>
                  ) : (
                    entryResults.map((result, index) => (
                      <div key={`${entry.id}-${index}`} className="rounded bg-muted/50 p-2">
                        <div className="font-medium">{result.page}</div>
                        <div className="text-muted-foreground">{result.detail}</div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
      <Pagination
        page={historyPage + 1}
        pageCount={historyPageCount}
        total={history.length}
        onPrev={props.onPrevPage}
        onNext={props.onNextPage}
      />
    </div>
  )
}

export function LintView() {
  const { t } = useTranslation()
  const novelMode = useWikiStore((s) => s.novelMode)
  const project = useWikiStore((s) => s.project)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const fileContent = useWikiStore((s) => s.fileContent)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setFileContent = useWikiStore((s) => s.setFileContent)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const lintRun = useWikiStore((s) => s.lintRun)
  const setLintRun = useWikiStore((s) => s.setLintRun)

  const typeConfig = useMemo(
    () => ({
      orphan: { icon: Unlink, label: t("lint.typeLabels.orphan") },
      "broken-link": { icon: Link2Off, label: t("lint.typeLabels.broken-link") },
      "no-outlinks": { icon: ArrowUpRight, label: t("lint.typeLabels.no-outlinks") },
      semantic: { icon: BrainCircuit, label: t("lint.typeLabels.semantic") },
    }),
    [t],
  )

  const results = lintRun?.results ?? []
  const running = lintRun?.running ?? false
  const hasRun = lintRun?.hasRun ?? false
  const error = lintRun?.error
  const [history, setHistory] = useState<GenerationHistoryEntry[]>([])
  const [historyPage, setHistoryPage] = useState(0)
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null)
  const [runSemantic, setRunSemantic] = useState(false)
  const [fixingId, setFixingId] = useState<string | null>(null)

  const setResults = useCallback((next: LintResult[] | ((prev: LintResult[]) => LintResult[])) => {
    const current = useWikiStore.getState().lintRun
    const prev = current?.results ?? []
    /* v8 ignore next -- React SetStateAction union normalization (updater fn vs value) */
    const nextResults = typeof next === "function" ? next(prev) : next
    if (!current) return
    useWikiStore.getState().setLintRun({ ...current, results: nextResults })
  }, [])

  const loadHistory = useCallback(async () => {
    setHistory(await listGenerationHistory(project!.path, "lint"))
    setHistoryPage(0)
  }, [project])

  useEffect(() => {
    if (!novelMode || !project) {
      setHistory([])
      setExpandedHistoryId(null)
      return
    }
    let cancelled = false
    void (async () => {
      const next = await listGenerationHistory(project.path, "lint")
      if (!cancelled) {
        setHistory(next)
        setHistoryPage(0)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [novelMode, project])

  const handleDeleteHistory = useCallback(
    async (entry: GenerationHistoryEntry) => {
      const confirmed = await requestConfirm(t("novel.history.deleteConfirm"))
      if (!confirmed) return
      await deleteGenerationHistoryEntry(project!.path, entry.filePath)
      setExpandedHistoryId((current) => (current === entry.id ? null : current))
      await loadHistory()
    },
    [project, loadHistory, t],
  )

  const handleRunLint = useCallback(async () => {
    if (!project || running) return
    await executeLintRun({
      projectPath: project.path,
      llmConfig,
      runSemantic,
      fileContent,
      novelMode,
      selectedFile,
      t,
      loadHistory,
      setLintRun,
    })
  }, [project, llmConfig, running, runSemantic, fileContent, novelMode, selectedFile, t, loadHistory, setLintRun])

  async function handleOpenPage(page: string) {
    if (!project) return
    const pp = normalizePath(project.path)
    const candidates = [`${pp}/wiki/${page}`, `${pp}/wiki/${page}.md`]
    setActiveView("wiki")
    for (const path of candidates) {
      try {
        const content = await readFile(path)
        setSelectedFile(path)
        setFileContent(content)
        return
      } catch {
        // try next
      }
    }
    setSelectedFile(candidates[0])
    setFileContent(i18n.t("lint.messages.unableToLoad", { page }))
  }

  async function handleFix(result: LintResult, index: number) {
    if (!project) return
    const pp = normalizePath(project.path)
    setFixingId(`${result.type}-${index}`)
    try {
      await applyLintIssueFix({ pp, result, index, setResults, t })
      const tree = await listDirectory(pp)
      setFileTree(tree)
      bumpDataVersion()
    } catch (err) {
      console.error("[LintView] Failed to fix lint issue:", err)
    } finally {
      setFixingId(null)
    }
  }

  async function handleDeleteOrphan(result: LintResult, index: number) {
    if (!project) return
    const pp = normalizePath(project.path)
    const pagePath = `${pp}/wiki/${result.page}`
    const confirmed = await requestConfirm(t("lint.deleteOrphanConfirm", { page: result.page }))
    if (!confirmed) return
    try {
      const { cascadeDeleteWikiPagesWithRefs } = await import("@/lib/wiki-page-delete")
      await cascadeDeleteWikiPagesWithRefs(pp, [pagePath])
      setResults((prev) => prev.filter((_, i) => i !== index))
      const tree = await listDirectory(pp)
      setFileTree(tree)
      bumpDataVersion()
    } catch (err) {
      console.error("[LintView] Failed to delete orphan page:", err)
    }
  }

  const warnings = results.filter((r) => r.severity === "warning")
  const infos = results.filter((r) => r.severity === "info")
  const historyPageCount = Math.max(1, Math.ceil(history.length / PAGINATION_PAGE_SIZE))
  const visibleHistory = history.slice(historyPage * PAGINATION_PAGE_SIZE, (historyPage + 1) * PAGINATION_PAGE_SIZE)

  return (
    <div className="editorial-studio-canvas flex h-full flex-col">
      <div className="shrink-0 flex items-center justify-between border-b border-border/75 bg-card/85 px-4 py-3">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold">{t(novelMode ? "novel.lint.title" : "lint.title")}</h2>
          {hasRun && results.length > 0 && (
            <span className="rounded-full bg-warning/20 px-2 py-0.5 text-xs font-medium text-warning-foreground">
              {results.length === 1
                ? t("lint.issues", { count: results.length })
                : t("lint.issues_plural", { count: results.length })}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
            <input
              type="checkbox"
              className="h-3 w-3"
              checked={runSemantic}
              onChange={(e) => setRunSemantic(e.target.checked)}
            />
            {t("lint.semantic")}
          </label>
          <Button size="sm" onClick={handleRunLint} disabled={running || !project}>
            <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${running ? "animate-spin" : ""}`} />
            {running ? t("lint.running") : t(novelMode ? "novel.lint.runLint" : "lint.runLint")}
          </Button>
        </div>
      </div>

      <div className="subtle-scroll flex min-h-0 flex-1 flex-col overflow-y-auto">
        <LintResultsBody
          error={error}
          hasRun={hasRun}
          novelMode={novelMode}
          results={results}
          warnings={warnings}
          infos={infos}
          fixingId={fixingId}
          typeConfig={typeConfig}
          onOpenPage={handleOpenPage}
          onFix={handleFix}
          onDeleteOrphan={handleDeleteOrphan}
          t={t}
        />
        {novelMode && history.length > 0 && (
          <LintHistorySection
            history={history}
            historyPage={historyPage}
            historyPageCount={historyPageCount}
            visibleHistory={visibleHistory}
            expandedHistoryId={expandedHistoryId}
            onToggleExpand={setExpandedHistoryId}
            onDeleteHistory={handleDeleteHistory}
            onPrevPage={() => setHistoryPage((p) => Math.max(0, p - 1))}
            onNextPage={() => setHistoryPage((p) => Math.min(historyPageCount - 1, p + 1))}
            t={t}
          />
        )}
      </div>
    </div>
  )
}

function SectionHeader({
  icon: Icon,
  label,
  count,
  color,
  t,
}: {
  icon: typeof AlertTriangle
  label: string
  count: number
  color: string
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  return (
    <div className={`flex items-center gap-1.5 px-1 py-1 text-xs font-semibold ${color}`}>
      <Icon className="h-3.5 w-3.5" />
      {t("lint.sectionCount", { label, count })}
    </div>
  )
}

function LintCard({
  result,
  index,
  fixing,
  onOpenPage,
  onFix,
  onDelete,
  typeConfig,
  t,
}: {
  result: LintResult
  index: number
  fixing: boolean
  onOpenPage: (page: string) => void
  onFix: (result: LintResult, index: number) => void
  onDelete?: (result: LintResult, index: number) => void
  typeConfig: Record<string, { icon: typeof AlertTriangle; label: string }>
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  const config = typeConfig[result.type] ?? typeConfig.semantic
  const Icon = config.icon

  return (
    <div className="rounded-lg border p-3 text-sm">
      <div className="mb-1.5 flex items-start gap-2">
        <Icon
          className={`mt-0.5 h-4 w-4 shrink-0 ${
            result.severity === "warning" ? "text-warning-foreground" : "text-info-foreground"
          }`}
        />
        <div className="flex-1 min-w-0">
          <div className="font-medium truncate">{result.page}</div>
          <div className="text-xs text-muted-foreground">{config.label}</div>
        </div>
      </div>

      {result.detail.length > 80 ? (
        <details className="mb-2">
          <summary className="cursor-pointer text-xs text-muted-foreground">{result.detail.slice(0, 80)}</summary>
          <p className="mt-1 text-xs text-muted-foreground">{result.detail}</p>
        </details>
      ) : (
        <p className="mb-2 text-xs text-muted-foreground">{result.detail}</p>
      )}

      {result.affectedPages && result.affectedPages.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1">
          {result.affectedPages.map((page) => (
            <button
              key={page}
              type="button"
              onClick={() => onOpenPage(page)}
              className="inline-flex items-center gap-0.5 rounded bg-accent/60 px-1.5 py-0.5 text-xs font-medium text-primary hover:bg-accent transition-colors"
            >
              {page}
            </button>
          ))}
        </div>
      )}

      <div className="flex items-center gap-1.5 mt-2">
        <Button
          variant="outline"
          size="sm"
          className="h-6 text-xs gap-1"
          onClick={() => onOpenPage(result.page)}
        >
          {t("lint.open")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="h-6 text-xs gap-1"
          disabled={fixing}
          onClick={() => onFix(result, index)}
        >
          <Wrench className="h-3 w-3" />
          {fixing ? t("lint.fixing") : t("lint.fix")}
        </Button>
        {onDelete && (
          <Button
            variant="outline"
            size="sm"
            className="h-6 text-xs gap-1 text-destructive hover:text-destructive"
            onClick={() => onDelete(result, index)}
          >
            <Trash2 className="h-3 w-3" />
            {t("lint.delete")}
          </Button>
        )}
      </div>
    </div>
  )
}
