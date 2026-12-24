import { Suspense, lazy, memo, useCallback, useEffect, useRef, useState } from "react"
import { Root as DialogRoot, Content as DialogContent, Title as DialogTitle } from "@radix-ui/react-dialog"
import type { TFunction } from "i18next"
import { useTranslation } from "react-i18next"
import {
  AlertTriangle,
  FileText,
  Pencil,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { deleteFile, readFile, writeFile } from "@/commands/fs"
import { WikiReader } from "@/components/editor/wiki-reader"
import { requestConfirm } from "@/lib/confirm-dialog"
import { parseFrontmatter } from "@/lib/frontmatter"
import { useWikiStore } from "@/stores/wiki-store"
import { loadMemoryCenterData, previewDeleteNovelSourceMemory } from "@/lib/novel/memory"
import type { MemoryCenterSnapshotCard } from "@/lib/novel/memory"
type DeleteLineagePreview = NonNullable<
  Awaited<ReturnType<typeof previewDeleteNovelSourceMemory>>["lineagePreview"]
>
import { StagedSnapshotsPanel } from "@/components/novel/staged-snapshots-panel"
import { formatOperationError } from "@/lib/format-operation-error"
import { toErrorMessage } from "@/lib/utils"

const SnapshotViewer = lazy(async () => {
  const mod = await import("@/components/novel/snapshot-viewer")
  return { default: mod.SnapshotViewer }
})

const FILE_LABEL_KEYS: Record<string, string> = {
  "character-states": "novel.memoryCenter.sections.characterStates",
  "character-cognition": "novel.memoryCenter.sections.cognition",
  "foreshadowing-tracker": "novel.memoryCenter.sections.foreshadowing",
  timeline: "novel.memoryCenter.sections.timeline",
  "canon-facts": "novel.memoryCenter.sections.canonFacts",
  conflicts: "novel.memoryCenter.sections.conflicts",
}

type MemoryCenterDetailView =
  | {
      kind: "snapshotList"
      title: string
      description: string
      cards: MemoryCenterSnapshotCard[]
      parentView: MemoryCenterDetailView | null
    }
  | {
      kind: "markdown"
      title: string
      description: string
      path: string
      content: string
      rawBlock: string
      editable: boolean
      deleteChapterNumber?: number
      parentView: MemoryCenterDetailView | null
    }

function splitRenderableMarkdown(markdown: string): { rawBlock: string; body: string } {
  const parsed = parseFrontmatter(markdown)
  return {
    rawBlock: parsed.rawBlock,
    body: parsed.rawBlock ? parsed.body : markdown,
  }
}

function snapshotNumberFromMarkdownPath(path: string): number | null {
  const normalized = path.replace(/\\/g, "/")
  const slashIndex = normalized.lastIndexOf("/")
  const fileName = slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized
  const outlineMatch = fileName.match(/^outline-(\d+)\.snapshot\.md$/i)
  if (outlineMatch) return -Number(outlineMatch[1])
  const chapterMatch = fileName.match(/^(\d+)\.snapshot\.md$/i)
  if (chapterMatch) return Number(chapterMatch[1])
  return null
}

const SnapshotCard = memo(function SnapshotCard({
  card,
  buttonId,
  onOpen,
  onEdit,
  onDelete,
  t,
}: {
  card: MemoryCenterSnapshotCard
  buttonId: string
  onOpen: (path: string, title: string, focusId: string) => void
  onEdit: (chapterNumber: number) => void
  onDelete: (chapterNumber: number, title: string) => void
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  const title = card.chapterTitle || t("novel.memoryCenter.snapshots.chapter", { chapter: card.chapterNumber })
  return (
    <div className="rounded-md border p-3">
      <div className="flex items-center justify-between gap-3">
        <div>
          <div className="text-sm font-semibold">
            {title}
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            {card.memorySynced
              ? t("novel.memoryCenter.snapshots.synced")
              : t("novel.memoryCenter.snapshots.unsynced")}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            id={buttonId}
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            onClick={() => onOpen(card.snapshotPath, title, buttonId)}
          >
            {t("novel.memoryCenter.snapshots.openSnapshot")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            onClick={() => onEdit(card.chapterNumber)}
          >
            <Pencil className="mr-1 h-3.5 w-3.5" />
            {t("novel.memoryCenter.edit")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-7 border-destructive/50 text-xs text-destructive hover:bg-destructive/10"
            onClick={() => onDelete(card.chapterNumber, title)}
          >
            <Trash2 className="mr-1 h-3.5 w-3.5" />
            {t("novel.memoryCenter.delete")}
          </Button>
        </div>
      </div>

      <p className="mt-3 text-sm leading-6 text-foreground">
        {card.summary || t("novel.memoryCenter.snapshots.summaryFallback")}
      </p>

      <div className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))] gap-3">
        <SnapshotList
          title={t("novel.snapshot.characterStateChanges")}
          items={card.characterStateChanges}
          hasMore={card.hasMoreCharacterStateChanges}
        />
        <SnapshotList
          title={t("novel.snapshot.knowledgeChanges")}
          items={card.knowledgeChanges}
          hasMore={card.hasMoreKnowledgeChanges}
        />
        <SnapshotList
          title={t("novel.snapshot.foreshadowingChanges")}
          items={card.foreshadowingChanges}
          hasMore={card.hasMoreForeshadowingChanges}
        />
        <SnapshotList
          title={t("novel.snapshot.timelineEvents")}
          items={card.timelineEvents}
          hasMore={card.hasMoreTimelineEvents}
        />
      </div>

      {card.endingHook ? (
        <div className="mt-3 rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{t("novel.snapshot.endingHook")}：</span>
          {card.endingHook}
        </div>
      ) : null}
    </div>
  )
})

const SnapshotList = memo(function SnapshotList({
  title,
  items,
  hasMore,
}: {
  title: string
  items: string[]
  hasMore: boolean
}) {
  if (items.length === 0) return null
  return (
    <div>
      <div className="text-xs font-medium text-muted-foreground">{title}</div>
      <ul className="mt-1 space-y-1 text-xs text-foreground">
        {items.map((item) => (
          <li key={`${title}-${item}`}>{item}</li>
        ))}
        {hasMore ? <li className="text-muted-foreground">…</li> : null}
      </ul>
    </div>
  )
})

function restoreMemoryCenterPosition(
  container: HTMLDivElement | null,
  scrollTop: number,
  focusId: string | null,
): void {
  if (container) {
    container.scrollTop = scrollTop
  }
  if (!focusId) return
  const target = document.getElementById(focusId)
  if (!(target instanceof HTMLElement)) return
  target.scrollIntoView({ block: "center" })
  target.focus({ preventScroll: true })
}

function useMemoryCenterAsyncAndRaf() {
  const mountedRef = useRef(true)
  const refreshTokenRef = useRef(0)
  const detailTokenRef = useRef(0)
  const rafs = useRef<{ restore: number | null; detailTop: number | null }>({
    restore: null,
    detailTop: null,
  })

  const cancelRaf = useCallback((key: "restore" | "detailTop") => {
    const id = rafs.current[key]
    if (id !== null) {
      cancelAnimationFrame(id)
      rafs.current[key] = null
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      cancelRaf("restore")
      cancelRaf("detailTop")
    }
  }, [cancelRaf])

  const scheduleRaf = useCallback(
    (key: "restore" | "detailTop", task: () => void) => {
      cancelRaf(key)
      rafs.current[key] = requestAnimationFrame(() => {
        rafs.current[key] = null
        task()
      })
      return () => cancelRaf(key)
    },
    [cancelRaf],
  )

  return { mountedRef, refreshTokenRef, detailTokenRef, scheduleRaf }
}

function useDeleteSnapshotLineagePreview(
  projectPath: string | undefined,
  pendingDelete: { kind: "snapshot" | "file"; chapterNumber?: number } | null,
): DeleteLineagePreview | null {
  const [preview, setPreview] = useState<DeleteLineagePreview | null>(null)
  useEffect(() => {
    if (!projectPath || !pendingDelete || pendingDelete.kind !== "snapshot" || !pendingDelete.chapterNumber || pendingDelete.chapterNumber <= 0) {
      setPreview(null)
      return
    }
    let cancelled = false
    void previewDeleteNovelSourceMemory(projectPath, {
      kind: "chapter",
      pagePath: `${projectPath}/wiki/chapters/chapter-${pendingDelete.chapterNumber}.md`,
      content: `chapter_number: ${pendingDelete.chapterNumber}`,
    })
      .then((res) => {
        if (!cancelled) setPreview(res.lineagePreview ?? null)
      })
      .catch((err) => {
        console.warn("[MemoryCenter] delete lineage preview unavailable:", toErrorMessage(err))
        if (!cancelled) setPreview(null)
      })
    return () => { cancelled = true }
  }, [projectPath, pendingDelete])
  return preview
}

function useStagedMemoryRebuildAction(params: {
  projectPath: string | undefined
  refresh: () => Promise<void>
  bumpDataVersion: () => void
  setError: (msg: string | null) => void
  setStatusMessage: (msg: string) => void
  t: TFunction
}) {
  const { projectPath, refresh, bumpDataVersion, setError, setStatusMessage, t } = params
  const [rebuilding, setRebuilding] = useState(false)

  const handleStagedRebuild = useCallback(async () => {
    if (!projectPath || rebuilding) return
    const confirmed = await requestConfirm(t("novel.memoryCenter.rebuildConfirm"))
    if (!confirmed) return
    setRebuilding(true)
    setError(null)
    setStatusMessage(t("novel.memoryCenter.rebuilding"))
    try {
      const { rebuildFromCommittedSnapshotStaged } = await import("@/lib/novel/chapter")
      const result = await rebuildFromCommittedSnapshotStaged(projectPath, { resume: true })
      bumpDataVersion()
      await refresh()
      setStatusMessage(
        t("novel.memoryCenter.rebuildSuccess", {
          chapters: result.processedChapters,
          projections: result.rebuiltProjectionIds.length,
        }),
      )
    } catch (err) {
      setStatusMessage("")
      setError(formatOperationError(t, err))
    } finally {
      setRebuilding(false)
    }
  }, [bumpDataVersion, projectPath, rebuilding, refresh, setError, setStatusMessage, t])

  return { rebuilding, handleStagedRebuild }
}

const MemoryCenterHeaderActions = memo(function MemoryCenterHeaderActions({
  hasDetail,
  loading,
  rebuilding,
  canRebuild,
  onCloseDetail,
  onRefresh,
  onStagedRebuild,
  t,
}: {
  hasDetail: boolean
  loading: boolean
  rebuilding: boolean
  canRebuild: boolean
  onCloseDetail: () => void
  onRefresh: () => void
  onStagedRebuild: () => void
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  if (hasDetail) {
    return (
      <Button id="memory-center-close-detail" size="sm" variant="outline" onClick={onCloseDetail}>
        <X className="mr-1.5 h-3.5 w-3.5" />
        {t("novel.memoryCenter.closeDetail")}
      </Button>
    )
  }
  return (
    <div className="flex shrink-0 items-center gap-2">
      {canRebuild ? (
        <Button
          id="memory-center-staged-rebuild"
          size="sm"
          variant="outline"
          onClick={onStagedRebuild}
          disabled={loading || rebuilding}
        >
          <RotateCcw className={`mr-1.5 h-3.5 w-3.5 ${rebuilding ? "animate-spin" : ""}`} />
          {rebuilding ? t("novel.memoryCenter.rebuilding") : t("novel.memoryCenter.rebuildAction")}
        </Button>
      ) : null}
      <Button size="sm" variant="outline" onClick={onRefresh} disabled={loading || rebuilding}>
        <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        {t("novel.memoryCenter.refresh")}
      </Button>
    </div>
  )
})

export function MemoryCenterView() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const selectedMemoryCenterEntry = useWikiStore((s) => s.selectedMemoryCenterEntry)
  const setSelectedMemoryCenterEntry = useWikiStore((s) => s.setSelectedMemoryCenterEntry)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const dataVersion = useWikiStore((s) => s.dataVersion)

  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [detailView, setDetailView] = useState<MemoryCenterDetailView | null>(null)
  const [statusMessage, setStatusMessage] = useState("")
  const [snapshotEditorNumber, setSnapshotEditorNumber] = useState<number | null>(null)
  const [pendingDelete, setPendingDelete] = useState<{
    kind: "snapshot" | "file"
    title: string
    path?: string
    chapterNumber?: number
  } | null>(null)
  const [deleting, setDeleting] = useState(false)

  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const detailViewRef = useRef<MemoryCenterDetailView | null>(null)
  detailViewRef.current = detailView
  const restoreScrollTop = useRef(0)
  const restoreFocusId = useRef<string | null>(null)
  const shouldRestorePosition = useRef(false)
  const { mountedRef, refreshTokenRef, detailTokenRef, scheduleRaf } = useMemoryCenterAsyncAndRaf()

  const refresh = useCallback(async () => {
    const token = ++refreshTokenRef.current
    const isActive = () => mountedRef.current && refreshTokenRef.current === token
    if (!project?.path || !selectedMemoryCenterEntry) {
      setError(null)
      setDetailView(null)
      setLoading(false)
      return
    }

    if (selectedMemoryCenterEntry === "dismantling-library") {
      setSelectedMemoryCenterEntry(null)
      setDetailView(null)
      setLoading(false)
      return
    }

    setLoading(true)
    setError(null)
    setStatusMessage("")
    setDetailView(null)
    try {
      const memoryData = await loadMemoryCenterData(project.path)
      if (!isActive()) return

      if (selectedMemoryCenterEntry === "snapshots") {
        setDetailView({
          kind: "snapshotList",
          title: t("novel.memoryCenter.snapshots.title"),
          description: t("novel.memoryCenter.snapshots.listDescription"),
          cards: memoryData.snapshots,
          parentView: null,
        })
        return
      }

      const file = memoryData.files.find((item) => item.key === selectedMemoryCenterEntry)
      if (!file) {
        setDetailView(null)
        return
      }

      const labelKey = FILE_LABEL_KEYS[file.key] ?? "novel.memoryCenter.openFile"
      const content = await readFile(file.path)
      if (!isActive()) return
      const rendered = splitRenderableMarkdown(content)
      setDetailView({
        kind: "markdown",
        title: t(labelKey),
        description: t("novel.memoryCenter.fileDetailDescription"),
        path: file.path,
        content: rendered.body,
        rawBlock: rendered.rawBlock,
        editable: true,
        parentView: null,
      })
    } catch (err) {
      if (isActive()) setError(toErrorMessage(err))
    } finally {
      if (isActive()) setLoading(false)
    }
  }, [mountedRef, project?.path, refreshTokenRef, selectedMemoryCenterEntry, setSelectedMemoryCenterEntry, t])

  useEffect(() => {
    if (Number.isNaN(dataVersion)) return
    void refresh()
  }, [refresh, dataVersion])

  useEffect(() => {
    if (detailView || !shouldRestorePosition.current) return
    shouldRestorePosition.current = false
    return scheduleRaf("restore", () =>
      restoreMemoryCenterPosition(scrollContainerRef.current, restoreScrollTop.current, restoreFocusId.current),
    )
  }, [detailView, scheduleRaf])

  const rememberOpenLocation = useCallback((focusId: string) => {
    restoreScrollTop.current = scrollContainerRef.current!.scrollTop
    restoreFocusId.current = focusId
  }, [])

  const openMarkdownDetail = useCallback(async (
    path: string,
    title: string,
    description: string,
    focusId: string,
  ) => {
    const token = ++detailTokenRef.current
    const isActive = () => mountedRef.current && detailTokenRef.current === token
    const currentDetail = detailViewRef.current
    const parentView = currentDetail?.kind === "snapshotList" ? currentDetail : null
    rememberOpenLocation(focusId)
    setError(null)
    try {
      const content = await readFile(path)
      if (!isActive()) return
      const rendered = splitRenderableMarkdown(content)
      const snapshotChapterNumber = snapshotNumberFromMarkdownPath(path)
      setDetailView({
        kind: "markdown",
        title,
        description,
        path,
        content: rendered.body,
        rawBlock: rendered.rawBlock,
        editable: snapshotChapterNumber === null,
        deleteChapterNumber: snapshotChapterNumber ?? undefined,
        parentView,
      })
      scheduleRaf("detailTop", () => scrollContainerRef.current?.scrollTo({ top: 0 }))
    } catch (err) {
      if (isActive()) setError(toErrorMessage(err))
    }
  }, [detailTokenRef, mountedRef, rememberOpenLocation, scheduleRaf])

  const openSnapshotDetail = useCallback((path: string, title: string, focusId: string) => {
    void openMarkdownDetail(
      path,
      title,
      t("novel.memoryCenter.snapshots.detailDescription"),
      focusId,
    )
  }, [openMarkdownDetail, t])

  const closeDetail = useCallback(() => {
    const currentDetail = detailViewRef.current
    if (currentDetail?.parentView) {
      setDetailView(currentDetail.parentView)
      return
    }
    shouldRestorePosition.current = true
    setDetailView(null)
    setSelectedMemoryCenterEntry(null)
  }, [setSelectedMemoryCenterEntry])

  const handleSaveMarkdown = useCallback(async (
    detail: Extract<MemoryCenterDetailView, { kind: "markdown" }>,
    nextContent: string,
  ) => {
    try {
      await writeFile(detail.path, `${detail.rawBlock}${nextContent}`)
      setDetailView({ ...detail, content: nextContent })
      setStatusMessage(t("novel.memoryCenter.saveSuccess"))
      bumpDataVersion()
    } catch (err) {
      setError(formatOperationError(t, err))
    }
  }, [bumpDataVersion, t])

  const requestDeleteMarkdown = useCallback((
    detail: Extract<MemoryCenterDetailView, { kind: "markdown" }>,
  ) => {
    if (detail.deleteChapterNumber !== undefined) {
      setPendingDelete({ kind: "snapshot", title: detail.title, chapterNumber: detail.deleteChapterNumber })
      return
    }
    setPendingDelete({ kind: "file", title: detail.title, path: detail.path })
  }, [])

  const requestDeleteSnapshot = useCallback((chapterNumber: number, title: string) => {
    setPendingDelete({ kind: "snapshot", title, chapterNumber })
  }, [])

  const confirmDelete = useCallback(async () => {
    if (!pendingDelete || !project?.path || deleting) return
    setDeleting(true)
    setError(null)
    try {
      if (pendingDelete.kind === "snapshot" && pendingDelete.chapterNumber !== undefined) {
        const { deleteChapterSnapshots } = await import("@/lib/novel/chapter")
        await deleteChapterSnapshots(project.path, pendingDelete.chapterNumber)
      } else {
        if (pendingDelete.kind === "file" && pendingDelete.path) {
          await deleteFile(pendingDelete.path)
          setDetailView(null)
          setSelectedMemoryCenterEntry(null)
        }
      }
      bumpDataVersion()
      if (pendingDelete.kind === "snapshot") {
        await refresh()
      }
      setPendingDelete(null)
      setStatusMessage(t("novel.memoryCenter.deleteSuccess"))
    } catch (err) {
      setError(formatOperationError(t, err))
    } finally {
      setDeleting(false)
    }
  }, [bumpDataVersion, deleting, pendingDelete, project?.path, refresh, setSelectedMemoryCenterEntry, t])

  const handleGoToWriting = useCallback(() => useWikiStore.getState().setActiveView("wiki"), [])
  const handleCloseDelete = useCallback(() => setPendingDelete(null), [])
  const handleConfirmDelete = useCallback(() => { void confirmDelete() }, [confirmDelete])
  const handleCloseSnapshotEditor = useCallback(() => { setSnapshotEditorNumber(null); void refresh() }, [refresh])
  const deleteLineagePreview = useDeleteSnapshotLineagePreview(project?.path, pendingDelete)
  const { rebuilding, handleStagedRebuild } = useStagedMemoryRebuildAction({
    projectPath: project?.path, refresh, bumpDataVersion, setError, setStatusMessage, t,
  })
  const handleRefreshClick = useCallback(() => { void refresh() }, [refresh])
  const handleStagedRebuildClick = useCallback(() => { void handleStagedRebuild() }, [handleStagedRebuild])

  if (loading && selectedMemoryCenterEntry && !detailView) {
    return <div className="flex h-full items-center justify-center text-sm text-muted-foreground"><RefreshCw className="mr-2 h-4 w-4 animate-spin" />{t("novel.memoryCenter.loading")}</div>
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between border-b px-4 py-3">
        <div className="min-w-0">
          <h1 className="text-sm font-semibold">{detailView?.title ?? t("novel.memoryCenter.title")}</h1>
          <p className="mt-1 text-xs text-muted-foreground">{detailView?.description ?? t("novel.memoryCenter.nextStepEmpty")}</p>
        </div>
        <MemoryCenterHeaderActions hasDetail={Boolean(detailView)} loading={loading} rebuilding={rebuilding} canRebuild={Boolean(project?.path)} onCloseDetail={closeDetail} onRefresh={handleRefreshClick} onStagedRebuild={handleStagedRebuildClick} t={t} />
      </div>

      <div ref={scrollContainerRef} className="subtle-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4">
        {error ? <div className="mb-4 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div> : null}
        {statusMessage ? <div className="mb-4 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-sm text-success-foreground">{statusMessage}</div> : null}
        {project?.path ? <StagedSnapshotsPanel open={true} projectPath={project.path} testIdPrefix="memory-center" onOpenSnapshotIngest={() => useWikiStore.getState().setActiveView("antigravityAcp")} className="mb-3 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs" /> : null}

        {!selectedMemoryCenterEntry ? (
          <MemoryCenterEmptyState t={t} onGoToWriting={handleGoToWriting} />
        ) : detailView ? (
          <MemoryCenterDetailPanel detailView={detailView} onOpenSnapshot={openSnapshotDetail} onEditSnapshot={setSnapshotEditorNumber} onDeleteSnapshot={requestDeleteSnapshot} onSaveMarkdown={handleSaveMarkdown} onDeleteMarkdown={requestDeleteMarkdown} t={t} />
        ) : (
          <div className="flex min-h-full flex-1 items-center justify-center text-sm text-muted-foreground"><RefreshCw className="mr-2 h-4 w-4 animate-spin" />{t("novel.memoryCenter.loading")}</div>
        )}
      </div>
      {snapshotEditorNumber !== null && project ? (
        <Suspense fallback={<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 text-sm text-white">{t("novel.snapshot.loading")}</div>}>
          <SnapshotViewer projectPath={project.path} chapterNumber={snapshotEditorNumber} onClose={handleCloseSnapshotEditor} />
        </Suspense>
      ) : null}
      <DeleteMemoryConfirmDialog open={pendingDelete !== null} title={pendingDelete?.title ?? ""} deleting={deleting} lineagePreview={deleteLineagePreview} onCancel={handleCloseDelete} onConfirm={handleConfirmDelete} t={t} />
    </div>
  )
}

const MemoryCenterEmptyState = memo(function MemoryCenterEmptyState({
  t,
  onGoToWriting,
}: {
  t: (key: string, opts?: Record<string, unknown>) => string
  onGoToWriting: () => void
}) {
  return (
    <EditorialEmptyState
      className="min-h-full flex-1"
      icon={<FileText className="h-5 w-5" />}
      title={t("novel.memoryCenter.selectPrompt")}
      description={t("novel.memoryCenter.selectHint")}
      primaryAction={{
        label: t("novel.memoryCenter.goToWriting"),
        onClick: onGoToWriting,
        testId: "memory-center-goto-writing",
      }}
      hints={[
        {
          title: t("novel.memoryCenter.snapshots.title"),
          description: t("novel.memoryCenter.snapshots.listDescription"),
        },
        {
          title: t("novel.memoryCenter.nextStepTitle"),
          description: t("novel.memoryCenter.emptyHint"),
        },
      ]}
    />
  )
})

const MemoryCenterDetailPanel = memo(function MemoryCenterDetailPanel({
  detailView,
  onOpenSnapshot,
  onEditSnapshot,
  onDeleteSnapshot,
  onSaveMarkdown,
  onDeleteMarkdown,
  t,
}: {
  detailView: MemoryCenterDetailView
  onOpenSnapshot: (path: string, title: string, focusId: string) => void
  onEditSnapshot: (chapterNumber: number) => void
  onDeleteSnapshot: (chapterNumber: number, title: string) => void
  onSaveMarkdown: (detail: Extract<MemoryCenterDetailView, { kind: "markdown" }>, content: string) => Promise<void>
  onDeleteMarkdown: (detail: Extract<MemoryCenterDetailView, { kind: "markdown" }>) => void
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  if (detailView.kind === "snapshotList") {
    return (
      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        {detailView.cards.map((card) => (
          <SnapshotCard
            key={card.chapterNumber}
            card={card}
            buttonId={`memory-center-detail-snapshot-${card.chapterNumber}`}
            onOpen={onOpenSnapshot}
            onEdit={onEditSnapshot}
            onDelete={onDeleteSnapshot}
            t={t}
          />
        ))}
      </div>
    )
  }

  return (
    <EditableMarkdownMemory
      detailView={detailView}
      onSave={onSaveMarkdown}
      onDelete={onDeleteMarkdown}
      t={t}
    />
  )
})

const EditableMarkdownMemory = memo(function EditableMarkdownMemory({
  detailView,
  onSave,
  onDelete,
  t,
}: {
  detailView: Extract<MemoryCenterDetailView, { kind: "markdown" }>
  onSave: (detail: Extract<MemoryCenterDetailView, { kind: "markdown" }>, content: string) => Promise<void>
  onDelete: (detail: Extract<MemoryCenterDetailView, { kind: "markdown" }>) => void
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(detailView.content)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setDraft(detailView.content)
    setEditing(false)
    setSaving(false)
  }, [detailView.path, detailView.content])

  async function handleSave() {
    setSaving(true)
    try {
      await onSave(detailView, draft)
      setEditing(false)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="rounded-lg border bg-background p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {detailView.editable ? t("novel.memoryCenter.editHint") : t("novel.memoryCenter.snapshots.detailDescription")}
        </p>
        <div className="flex items-center gap-1">
          {detailView.editable && editing ? (
            <>
              <Button size="sm" variant="outline" disabled={saving} onClick={() => void handleSave()}>
                <Save className="mr-1.5 h-3.5 w-3.5" />
                {saving ? t("novel.memoryCenter.saving") : t("novel.memoryCenter.save")}
              </Button>
              <Button size="sm" variant="ghost" disabled={saving} onClick={() => {
                setDraft(detailView.content)
                setEditing(false)
              }}>
                {t("novel.memoryCenter.cancel")}
              </Button>
            </>
          ) : detailView.editable ? (
            <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
              <Pencil className="mr-1.5 h-3.5 w-3.5" />
              {t("novel.memoryCenter.edit")}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            className="border-destructive/50 text-destructive hover:bg-destructive/10"
            onClick={() => onDelete(detailView)}
          >
            <Trash2 className="mr-1.5 h-3.5 w-3.5" />
            {t("novel.memoryCenter.delete")}
          </Button>
        </div>
      </div>
      {editing ? (
        <textarea
          aria-label={t("novel.memoryCenter.editHint")}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          className="min-h-[420px] w-full rounded-md border border-border bg-background px-3 py-2 text-sm leading-6 text-foreground outline-none focus:border-ring"
        />
      ) : (
        <WikiReader body={detailView.content} />
      )}
    </div>
  )
})

const DeleteMemoryConfirmDialog = memo(function DeleteMemoryConfirmDialog({
  open,
  title,
  deleting,
  lineagePreview,
  onCancel,
  onConfirm,
  t,
}: {
  open: boolean
  title: string
  deleting: boolean
  lineagePreview: DeleteLineagePreview | null
  onCancel: () => void
  onConfirm: () => void
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  // TASK-LE-5 (ISS-20260715-001): 迁移到 @radix-ui/react-dialog。
  // Radix 内建：role=dialog/aria-modal、Escape 关闭、focus trap、scroll lock、
  // 背景 aria-hidden(inert)。deleting 中 Escape 不关闭（onEscapeKeyDown 守卫）。
  // 焦点恢复：本组件常驻挂载（open 受控），open 翻真时的渲染期记录打开前的
  // 焦点元素，翻假时归还（WCAG 2.4.3/3.2.1）。
  const previouslyFocusedRef = useRef<{ el: HTMLElement | null } | null>(null)
  if (open && previouslyFocusedRef.current === null) {
    previouslyFocusedRef.current = { el: document.activeElement as HTMLElement | null }
  }
  useEffect(() => {
    if (!open && previouslyFocusedRef.current) {
      const { el } = previouslyFocusedRef.current
      previouslyFocusedRef.current = null
      el!.focus()
    }
  }, [open])

  if (!open) return null

  return (
    <DialogRoot
      open
      onOpenChange={(next) => {
        if (!next && !deleting) onCancel()
      }}
    >
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4">
      <DialogContent
        asChild
        aria-describedby={undefined}
        aria-modal={true}
        onOpenAutoFocus={(event) => {
          // 保持原行为：初始焦点落在模态容器而非第一个可聚焦元素
          event.preventDefault()
          ;(event.currentTarget as HTMLElement).focus()
        }}
        onInteractOutside={(event) => {
          // 原实现不响应点击遮罩关闭
          event.preventDefault()
        }}
        onEscapeKeyDown={(event) => {
          // 删除进行中不允许 Escape 取消
          if (deleting) event.preventDefault()
        }}
      >
      <div className="w-full max-w-md rounded-lg border border-destructive/60 bg-background elevation-3 outline-none" tabIndex={-1}>
        <div className="flex items-start gap-3 border-b border-destructive/30 bg-destructive/10 px-4 py-3 text-destructive">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />
          <div className="min-w-0">
            <DialogTitle asChild>
              <h3 className="text-sm font-semibold">{t("novel.memoryCenter.deleteConfirmTitle")}</h3>
            </DialogTitle>
            <p className="mt-1 truncate text-xs opacity-80">{title}</p>
          </div>
        </div>
        <div className="px-4 py-4">
          <p className="text-sm leading-6 text-foreground">
            {t("novel.memoryCenter.deleteConfirmBody")}
          </p>
          {lineagePreview?.lineageAvailable
            && (lineagePreview.removedEntityIds.length > 0
              || lineagePreview.removedEdgeIds.length > 0
              || lineagePreview.removedWithEndpointRelations.length > 0) ? (
            <div
              data-testid="delete-lineage-preview"
              className="mt-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs leading-5 text-foreground"
            >
              <div className="font-medium">{t("novel.memoryCenter.deleteLineageTitle")}</div>
              <div className="mt-1 text-muted-foreground">
                {t("novel.memoryCenter.deleteLineageSummary", {
                  entities: lineagePreview.removedEntityIds.length,
                  edges: lineagePreview.removedEdgeIds.length,
                  manualEdges: lineagePreview.removedWithEndpointRelations.length,
                })}
              </div>
            </div>
          ) : null}
        </div>
        <div className="flex justify-end gap-2 border-t px-4 py-3">
          <Button type="button" variant="outline" disabled={deleting} onClick={onCancel}>
            {t("novel.memoryCenter.cancel")}
          </Button>
          <Button
            type="button"
            disabled={deleting}
            onClick={onConfirm}
            className="border border-destructive bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            {deleting ? t("novel.memoryCenter.deleting") : t("novel.memoryCenter.deleteConfirmAction")}
          </Button>
        </div>
      </div>
      </DialogContent>
    </div>
    </DialogRoot>
  )
})
