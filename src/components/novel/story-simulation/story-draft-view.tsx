import { useState, useEffect, useRef } from "react"
import { useTranslation } from "react-i18next"
import { ArrowLeft, Check, Copy, Download, FileText, BookOpen, Pencil, Save } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { exportDraft, importDraftToChapters, getNextChapterNumber } from "@/lib/novel"
import type { StoryDraft } from "@/lib/novel/director"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useStorySimulationStore } from "@/stores/story-simulation-store"
import { useWikiStore } from "@/stores/wiki-store"
import { refreshProjectState } from "@/lib/project-refresh"
import { formatOperationError } from "@/lib/format-operation-error"
import { logger, toErrorMessage } from "@/lib/utils"

interface StoryDraftViewProps {
  onBack: () => void
}

interface ImportResult {
  count: number
  startChapter: number
  paths: string[]
  draftIds: string[]
  backedUpCount: number
}

interface ImportProgress {
  current: number
  total: number
  title: string
}

interface UseStoryDraftImportArgs {
  draft: StoryDraft | null
  projectPath: string | undefined
  currentFramework: ReturnType<typeof useStorySimulationStore.getState>["currentFramework"]
  setTransientError: ReturnType<typeof useStorySimulationStore.getState>["setTransientError"]
  setActiveView: ReturnType<typeof useWikiStore.getState>["setActiveView"]
}

function useStoryDraftImport({
  draft, projectPath, currentFramework, setTransientError, setActiveView,
}: UseStoryDraftImportArgs) {
  const { t } = useTranslation()
  const [importing, setImporting] = useState(false)
  const [showImportDialog, setShowImportDialog] = useState(false)
  const [importResult, setImportResult] = useState<ImportResult | null>(null)
  const [startChapter, setStartChapter] = useState(1)
  const [overwrite, setOverwrite] = useState(false)
  const [autoStartChapter, setAutoStartChapter] = useState(true)
  const [selectedIndices, setSelectedIndices] = useState<number[]>([])
  const [importProgress, setImportProgress] = useState<ImportProgress | null>(null)
  const autoStartCancelRef = useRef<(() => void) | null>(null)

  useEffect(() => () => {
    autoStartCancelRef.current?.()
  }, [])

  // 打开对话框时自动计算下一个章节号，并默认全选
  useEffect(() => {
    if (showImportDialog && projectPath && autoStartChapter && !importResult && draft) {
      let cancelled = false
      void (async () => {
        try {
          const next = await getNextChapterNumber(projectPath)
          if (!cancelled) setStartChapter(next)
        } catch (err) {
          // 计算失败时使用默认值
          logger.warn("StoryDraftView", "failed to compute next chapter number; keeping default", {
            projectPath,
            error: toErrorMessage(err),
          })
        }
      })()
      if (selectedIndices.length === 0) {
        setSelectedIndices(draft.chapters.map((_, i) => i))
      }
      return () => {
        cancelled = true
      }
    }
  }, [showImportDialog, projectPath, autoStartChapter, importResult, draft, selectedIndices.length])

  const handleImport = async () => {
    if (!projectPath || !currentFramework || !draft) return
    /* v8 ignore next -- 台账 story-draft-view.tsx L105：handleImport 空选守卫 —— 按钮 disabled={importing || selectedIndices.length === 0} 逐字等价 */
    if (selectedIndices.length === 0) {
      setTransientError(t("storySimulation.selectAtLeastOne"), 3000)
      return
    }
    setImporting(true)
    try {
      const result = await importDraftToChapters(projectPath, currentFramework, draft, {
        startChapter,
        overwrite,
        selectedIndices,
        onProgress: (current, total, title) => setImportProgress({ current, total, title }),
      })
      setImportResult({
        count: result.importedCount,
        startChapter: result.startChapter,
        paths: result.chapterPaths,
        draftIds: result.draftIds ?? [],
        backedUpCount: result.backedUpPaths.length,
      })
      // 刷新项目状态（Draft-first：绝不将 .qm-drafts/ 路径设为正式选中章节）
      await refreshProjectState(projectPath)
    } catch (err) {
      setTransientError(formatOperationError(t, err), 5000)
    } finally {
      setImporting(false)
      setImportProgress(null)
    }
  }

  const handleCloseDialog = () => {
    setShowImportDialog(false)
    setImportResult(null)
    setAutoStartChapter(true)
    setOverwrite(false)
    setSelectedIndices([])
  }

  const handleGoToChapters = () => {
    handleCloseDialog()
    setActiveView("wiki")
  }

  const toggleChapter = (idx: number) => {
    setSelectedIndices((prev) => (prev.includes(idx) ? prev.filter((i) => i !== idx) : [...prev, idx]))
  }

  const toggleAll = () => {
    if (!draft) return
    setSelectedIndices(selectedIndices.length === draft.chapters.length ? [] : draft.chapters.map((_, i) => i))
  }

  const handleAutoStartChange = (checked: boolean) => {
    autoStartCancelRef.current?.()
    autoStartCancelRef.current = null
    setAutoStartChapter(checked)
    if (checked && projectPath) {
      let cancelled = false
      autoStartCancelRef.current = () => {
        cancelled = true
      }
      void getNextChapterNumber(projectPath)
        .then((next) => {
          if (!cancelled) setStartChapter(next)
        })
        .catch((err: unknown) => {
          logger.warn("StoryDraftView", "failed to recompute next chapter number on toggle", {
            projectPath,
            error: toErrorMessage(err),
          })
        })
    }
  }

  return {
    importing, showImportDialog, setShowImportDialog, importResult, startChapter, setStartChapter,
    overwrite, setOverwrite, autoStartChapter, selectedIndices, importProgress,
    handleImport, handleCloseDialog, handleGoToChapters, toggleChapter, toggleAll, handleAutoStartChange,
  }
}

interface StoryDraftHeaderProps {
  copied: boolean
  exporting: boolean
  importing: boolean
  onBack: () => void
  onOpenImport: () => void
  onExport: () => void
  onCopyAll: () => void
}

function StoryDraftHeader({
  copied, exporting, importing, onBack, onOpenImport, onExport, onCopyAll,
}: StoryDraftHeaderProps) {
  const { t } = useTranslation()
  return (
    <div className="flex items-center justify-between border-b px-4 py-3">
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="icon-sm" onClick={onBack} title={t("common.back")} aria-label={t("common.back")}>
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <h2 className="text-sm font-semibold">{t("storySimulation.draftTitle")}</h2>
      </div>
      <div className="flex items-center gap-2">
        <Button variant="default" size="sm" onClick={onOpenImport} disabled={importing}>
          <BookOpen className="mr-1 h-3.5 w-3.5" />
          {t("storySimulation.importToChapters")}
        </Button>
        <Button variant="outline" size="sm" onClick={onExport} disabled={exporting}>
          <Download className="mr-1 h-3.5 w-3.5" />
          {exporting ? t("storySimulation.exporting") : t("storySimulation.exportMd")}
        </Button>
        <Button variant="outline" size="sm" onClick={onCopyAll}>
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? t("storySimulation.copied") : t("storySimulation.copyAll")}
        </Button>
      </div>
    </div>
  )
}

function StoryDraftChapterList({ draft, onEditChapter }: { draft: StoryDraft; onEditChapter: (idx: number) => void }) {
  const { t } = useTranslation()
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4">
      <div className="w-full min-w-0 space-y-4">
        <div className="text-xs text-muted-foreground">
          {t("storySimulation.totalWords")}: {draft.totalWords}
        </div>
        {draft.chapters.map((chapter, idx) => (
          <div key={`${chapter.title}-${idx}`} className="rounded-lg border p-4">
            <h3 className="mb-2 flex items-center gap-2 font-medium">
              <FileText className="h-4 w-4 text-muted-foreground" />
              {chapter.title}
              <Button
                variant="ghost"
                size="sm"
                className="ml-auto h-7 w-7 p-0 opacity-50 hover:opacity-100"
                onClick={() => onEditChapter(idx)}
                title={t("storySimulation.editChapter")}
                aria-label={t("storySimulation.editChapter")}
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
            </h3>
            <p className="whitespace-pre-wrap text-sm leading-relaxed">{chapter.content}</p>
            {chapter.rawContent && chapter.rawContent !== chapter.content && (
              <div className="mt-2 inline-flex w-fit items-center rounded-full border border-warning/45 bg-warning/15 px-2.5 py-0.5 text-xs text-warning-foreground">
                {t("storySimulation.editedBadge")}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

function ImportResultSummary({ result }: { result: ImportResult }) {
  const { t } = useTranslation()
  return (
    <div className="space-y-3 py-2">
      <div className="rounded-lg border border-success/40 bg-success/12 p-3 text-sm text-success-foreground">
        <div className="font-medium">{t("storySimulation.importSuccessCount", { count: result.count })}</div>
        <div className="mt-1 text-xs opacity-80">
          {t("storySimulation.chapterRange", {
            start: result.startChapter,
            end: result.startChapter + result.count - 1,
          })}
        </div>
        {result.backedUpCount > 0 && (
          <div className="mt-1 text-xs opacity-80">
            {t("storySimulation.autoBackupCount", { count: result.backedUpCount })}
          </div>
        )}
      </div>
      <div
        data-testid="story-draft-inbox-guidance"
        className="rounded-lg border border-border/60 bg-muted/40 p-3 text-xs text-muted-foreground"
      >
        {t("storySimulation.importDraftInboxGuidance")}
      </div>
    </div>
  )
}

interface ImportOptionsFormProps {
  draft: StoryDraft
  selectedIndices: number[]
  autoStartChapter: boolean
  startChapter: number
  overwrite: boolean
  onToggleAll: () => void
  onToggleChapter: (idx: number) => void
  onAutoStartChange: (checked: boolean) => void
  onStartChapterChange: (chapter: number) => void
  onOverwriteChange: (checked: boolean) => void
}

function ImportOptionsForm({
  draft, selectedIndices, autoStartChapter, startChapter, overwrite,
  onToggleAll, onToggleChapter, onAutoStartChange, onStartChapterChange, onOverwriteChange,
}: ImportOptionsFormProps) {
  const { t } = useTranslation()
  const allSelected = selectedIndices.length === draft.chapters.length
  return (
    <div className="space-y-4 py-2">
      {/* 章节选择 */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-sm font-medium">{t("storySimulation.selectChapters")}</span>
          <button
            type="button"
            onClick={onToggleAll}
            aria-label={allSelected ? t("storySimulation.deselectAll") : t("storySimulation.selectAll")}
            className="text-xs text-primary hover:underline"
          >
            {allSelected ? t("storySimulation.deselectAll") : t("storySimulation.selectAll")}
          </button>
        </div>
        <div className="max-h-48 space-y-1 overflow-y-auto rounded border p-2">
          {draft.chapters.map((chapter, idx) => (
            <label key={`${chapter.title}-${idx}`} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 hover:bg-accent">
              <input
                type="checkbox"
                checked={selectedIndices.includes(idx)}
                onChange={() => onToggleChapter(idx)}
                className="h-4 w-4 rounded border-input text-primary focus:ring-primary"
              />
              <span className="flex-1 truncate text-sm">{idx + 1}. {chapter.title}</span>
              <span className="text-xs text-muted-foreground">
                {t("storySimulation.chapterWords", { count: chapter.content.length })}
              </span>
            </label>
          ))}
        </div>
        <div className="text-xs text-muted-foreground">
          {t("storySimulation.selectedChapters", { selected: selectedIndices.length, total: draft.chapters.length })}
        </div>
      </div>

      {/* 起始章节号 */}
      <div className="space-y-2">
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={autoStartChapter}
            onChange={(e) => onAutoStartChange(e.target.checked)}
            className="h-4 w-4 rounded border-input text-primary focus:ring-primary"
          />
          <span className="text-sm font-medium">{t("storySimulation.autoStartChapter")}</span>
        </label>
        {!autoStartChapter ? (
          <div className="flex items-center gap-2 pl-6">
            <span className="text-sm text-muted-foreground">{t("storySimulation.startChapterLabel")}</span>
            <Input
              type="number"
              min={1}
              value={startChapter}
              onChange={(e) => onStartChapterChange(Math.max(1, parseInt(e.target.value, 10) || 1))}
              className="w-24"
            />
            <span className="text-xs text-muted-foreground">
              {t("storySimulation.willStartAt", { chapter: startChapter })}
            </span>
          </div>
        ) : (
          <div className="pl-6 text-xs text-muted-foreground">
            {t("storySimulation.autoStartHint", { chapter: startChapter })}
          </div>
        )}
      </div>

      {/* 覆盖选项 */}
      <div className="space-y-2">
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={overwrite}
            onChange={(e) => onOverwriteChange(e.target.checked)}
            className="h-4 w-4 rounded border-input text-primary focus:ring-primary"
          />
          <span className="text-sm font-medium">{t("storySimulation.overwriteFiles")}</span>
        </label>
        <p className={`pl-6 text-xs ${overwrite ? "text-success-foreground" : "text-warning-foreground"}`}>
          {overwrite ? t("storySimulation.overwriteBackupHint") : t("storySimulation.overwriteWarnHint")}
        </p>
      </div>
    </div>
  )
}

interface StoryDraftImportDialogProps {
  draft: StoryDraft
  state: ReturnType<typeof useStoryDraftImport>
}

function StoryDraftImportDialog({ draft, state }: StoryDraftImportDialogProps) {
  const { t } = useTranslation()
  return (
    <Dialog
      open={state.showImportDialog}
      onOpenChange={(open) => {
        if (!open) state.handleCloseDialog()
        /* v8 ignore start -- 台账 story-draft-view.tsx L288：该 Dialog 无 DialogTrigger，受控 open 只由按钮置 true，Radix 不会产出 onOpenChange(true) */
        else state.setShowImportDialog(true)
        /* v8 ignore stop */
      }}
    >
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {state.importResult ? t("storySimulation.importSuccess") : t("storySimulation.importDraftTitle")}
          </DialogTitle>
          {!state.importResult && <DialogDescription>{t("storySimulation.importDesc")}</DialogDescription>}
        </DialogHeader>

        {state.importResult ? (
          <ImportResultSummary result={state.importResult} />
        ) : (
          <ImportOptionsForm
            draft={draft}
            selectedIndices={state.selectedIndices}
            autoStartChapter={state.autoStartChapter}
            startChapter={state.startChapter}
            overwrite={state.overwrite}
            onToggleAll={state.toggleAll}
            onToggleChapter={state.toggleChapter}
            onAutoStartChange={state.handleAutoStartChange}
            onStartChapterChange={state.setStartChapter}
            onOverwriteChange={state.setOverwrite}
          />
        )}

        <DialogFooter>
          {state.importResult ? (
            <>
              <Button variant="outline" onClick={state.handleCloseDialog}>{t("storySimulation.stayHere")}</Button>
              <Button onClick={state.handleGoToChapters}>{t("storySimulation.goToChapters")}</Button>
            </>
          ) : state.importing && state.importProgress ? (
            <div className="w-full space-y-2">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span className="truncate">{t("storySimulation.importingChapter", { title: state.importProgress.title })}</span>
                <span className="shrink-0">{state.importProgress.current}/{state.importProgress.total}</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-300"
                  style={{ width: `${(state.importProgress.current / state.importProgress.total) * 100}%` }}
                />
              </div>
            </div>
          ) : (
            <>
              <Button variant="outline" onClick={state.handleCloseDialog} disabled={state.importing}>
                {t("storySimulation.cancel")}
              </Button>
              <Button onClick={state.handleImport} disabled={state.importing || state.selectedIndices.length === 0}>
                {state.importing
                  ? t("storySimulation.importing")
                  : t("storySimulation.confirmImportCount", { count: state.selectedIndices.length })}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

interface StoryDraftEditDialogProps {
  open: boolean
  editTitle: string
  editContent: string
  onTitleChange: (value: string) => void
  onContentChange: (value: string) => void
  onCancel: () => void
  onSave: () => void
}

function StoryDraftEditDialog({
  open, editTitle, editContent, onTitleChange, onContentChange, onCancel, onSave,
}: StoryDraftEditDialogProps) {
  const { t } = useTranslation()
  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) onCancel() }}>
      <DialogContent className="max-h-[90vh] max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t("storySimulation.editChapter")}</DialogTitle>
          <DialogDescription>{t("storySimulation.editChapterDesc")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <label htmlFor="story-draft-edit-title" className="mb-1 block text-xs font-medium text-muted-foreground">
              {t("storySimulation.chapterTitleLabel")}
            </label>
            <Input id="story-draft-edit-title" value={editTitle} onChange={(e) => onTitleChange(e.target.value)} className="text-sm" />
          </div>
          <div>
            <div className="mb-1 flex items-center justify-between">
              <label htmlFor="story-draft-edit-content" className="text-xs font-medium text-muted-foreground">
                {t("storySimulation.chapterContentLabel")}
              </label>
              <span className="text-xs text-muted-foreground">
                {t("storySimulation.wordCount", { count: editContent.length })}
              </span>
            </div>
            <Textarea
              id="story-draft-edit-content"
              aria-label={t("storySimulation.chapterContentLabel")}
              value={editContent}
              onChange={(e) => onContentChange(e.target.value)}
              className="min-h-[50vh] text-sm leading-relaxed"
              autoFocus
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>{t("storySimulation.discard")}</Button>
          <Button onClick={onSave}>
            <Save className="mr-1 h-3.5 w-3.5" />
            {t("storySimulation.saveChanges")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function StoryDraftView({ onBack }: StoryDraftViewProps) {
  const { t } = useTranslation()
  const projectPath = useWikiStore((s) => s.project?.path)
  const currentFramework = useStorySimulationStore((s) => s.currentFramework)
  const draft = useStorySimulationStore((s) => s.currentDraft)
  const setCurrentDraft = useStorySimulationStore((s) => s.setCurrentDraft)
  const setTransientError = useStorySimulationStore((s) => s.setTransientError)
  const setTransientInfoMessage = useStorySimulationStore((s) => s.setTransientInfoMessage)
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const [copied, setCopied] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [editingChapterIdx, setEditingChapterIdx] = useState<number | null>(null)
  const [editContent, setEditContent] = useState("")
  const [editTitle, setEditTitle] = useState("")
  const importState = useStoryDraftImport({ draft, projectPath, currentFramework, setTransientError, setActiveView })

  if (!draft) return null

  const handleCopyAll = async () => {
    const text = draft.chapters.map((ch) => `${ch.title}\n\n${ch.content}`).join("\n\n---\n\n")
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch (err) {
      logger.warn("StoryDraftView", "failed to copy draft chapters to clipboard", {
        error: toErrorMessage(err),
      })
    }
  }

  const handleExport = async () => {
    if (!projectPath || !currentFramework) return
    setExporting(true)
    try {
      const filePath = await exportDraft(projectPath, currentFramework, draft)
      setTransientInfoMessage(t("storySimulation.draftExported", { path: filePath }), 5000)
    } catch (err) {
      setTransientError(formatOperationError(t, err), 5000)
    } finally {
      setExporting(false)
    }
  }

  const openEditDialog = (idx: number) => {
    const chapter = draft.chapters[idx]
    setEditTitle(chapter.title)
    setEditContent(chapter.content)
    setEditingChapterIdx(idx)
  }

  const saveEdit = () => {
    /* v8 ignore next -- 台账 story-draft-view.tsx L186：saveEdit —— 编辑对话框仅在 editingChapterIdx 非空时渲染 */
    if (editingChapterIdx === null) return
    const updatedDraft: StoryDraft = {
      ...draft,
      chapters: draft.chapters.map((ch, i) =>
        i === editingChapterIdx ? { ...ch, title: editTitle.trim() || ch.title, content: editContent } : ch,
      ),
    }
    setCurrentDraft(updatedDraft)
    setEditingChapterIdx(null)
  }

  return (
    <div className="flex h-full flex-col">
      <StoryDraftHeader
        copied={copied}
        exporting={exporting}
        importing={importState.importing}
        onBack={onBack}
        onOpenImport={() => importState.setShowImportDialog(true)}
        onExport={handleExport}
        onCopyAll={handleCopyAll}
      />
      <StoryDraftChapterList draft={draft} onEditChapter={openEditDialog} />
      <StoryDraftImportDialog draft={draft} state={importState} />
      <StoryDraftEditDialog
        open={editingChapterIdx !== null}
        editTitle={editTitle}
        editContent={editContent}
        onTitleChange={setEditTitle}
        onContentChange={setEditContent}
        onCancel={() => setEditingChapterIdx(null)}
        onSave={saveEdit}
      />
    </div>
  )
}
