import { useState, useEffect } from "react"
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

interface StoryDraftViewProps {
  onBack: () => void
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
  const [importing, setImporting] = useState(false)
  const [showImportDialog, setShowImportDialog] = useState(false)
  const [importResult, setImportResult] = useState<{
    count: number
    startChapter: number
    paths: string[]
    draftIds: string[]
    backedUpCount: number
  } | null>(null)
  const [startChapter, setStartChapter] = useState(1)
  const [overwrite, setOverwrite] = useState(false)
  const [autoStartChapter, setAutoStartChapter] = useState(true)
  const [selectedIndices, setSelectedIndices] = useState<number[]>([])
  const [importProgress, setImportProgress] = useState<{ current: number; total: number; title: string } | null>(null)
  const [editingChapterIdx, setEditingChapterIdx] = useState<number | null>(null)
  const [editContent, setEditContent] = useState("")
  const [editTitle, setEditTitle] = useState("")

  // 打开对话框时自动计算下一个章节号，并默认全选
  useEffect(() => {
    if (showImportDialog && projectPath && autoStartChapter && !importResult && draft) {
      let cancelled = false
      void (async () => {
        try {
          const next = await getNextChapterNumber(projectPath)
          if (!cancelled) setStartChapter(next)
        } catch {
          // 计算失败时使用默认值
        }
      })()
      // 默认全选
      if (selectedIndices.length === 0 && draft) {
        setSelectedIndices(draft.chapters.map((_, i) => i))
      }
      return () => {
        cancelled = true
      }
    }
  }, [showImportDialog, projectPath, autoStartChapter, importResult, draft, selectedIndices.length])

  if (!draft) return null

  const handleCopyAll = async () => {
    const text = draft.chapters
      .map((ch) => `${ch.title}\n\n${ch.content}`)
      .join("\n\n---\n\n")
    await navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const handleExport = async () => {
    if (!projectPath || !currentFramework || !draft) return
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

  const handleImport = async () => {
    if (!projectPath || !currentFramework || !draft) return
    /* v8 ignore next -- 台账 story-draft-view.tsx L105：handleImport 空选守卫 —— 按钮 disabled={importing || selectedIndices.length === 0}（L462）逐字等价 */
    if (selectedIndices.length === 0) {
      setTransientError(t("storySimulation.selectAtLeastOne"), 3000)
      return
    }
    setImporting(true)
    try {
      const result = await importDraftToChapters(
        projectPath,
        currentFramework,
        draft,
        {
          startChapter,
          overwrite,
          selectedIndices,
          onProgress: (current, total, title) => {
            setImportProgress({ current, total, title })
          },
        },
      )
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

  const handleGoToChapters = () => {
    setShowImportDialog(false)
    setImportResult(null)
    setAutoStartChapter(true)
    setOverwrite(false)
    setSelectedIndices([])
    setActiveView("wiki")
  }

  const handleCloseDialog = () => {
    setShowImportDialog(false)
    setImportResult(null)
    setAutoStartChapter(true)
    setOverwrite(false)
    setSelectedIndices([])
  }

  const toggleChapter = (idx: number) => {
    setSelectedIndices((prev) =>
      prev.includes(idx) ? prev.filter((i) => i !== idx) : [...prev, idx],
    )
  }

  const toggleAll = () => {
    if (draft && selectedIndices.length === draft.chapters.length) {
      setSelectedIndices([])
    } else if (draft) {
      setSelectedIndices(draft.chapters.map((_, i) => i))
    }
  }

  const openEditDialog = (idx: number) => {
    /* v8 ignore next -- 台账 story-draft-view.tsx L178：openEditDialog —— 唯一入口 L265 在 draft.chapters.map 内，渲染前提已保证 draft 非空 */
    if (!draft) return
    const chapter = draft.chapters[idx]
    setEditTitle(chapter.title)
    setEditContent(chapter.content)
    setEditingChapterIdx(idx)
  }

  const saveEdit = () => {
    /* v8 ignore next -- 台账 story-draft-view.tsx L186：saveEdit —— 编辑对话框仅在 editingChapterIdx 非空时渲染，且打开前已要求 draft */
    if (editingChapterIdx === null || !draft) return
    const updatedDraft: StoryDraft = {
      ...draft,
      chapters: draft.chapters.map((ch, i) =>
        i === editingChapterIdx
          ? { ...ch, title: editTitle.trim() || ch.title, content: editContent }
          : ch,
      ),
    }
    setCurrentDraft(updatedDraft)
    setEditingChapterIdx(null)
  }

  const cancelEdit = () => {
    setEditingChapterIdx(null)
  }

  const allSelected = draft && selectedIndices.length === draft.chapters.length

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b px-4 py-3">
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onBack}
            title={t("common.back", { defaultValue: "返回" })}
            aria-label={t("common.back", { defaultValue: "返回" })}
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <h2 className="text-sm font-semibold">{t("storySimulation.draftTitle")}</h2>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="default"
            size="sm"
            onClick={() => setShowImportDialog(true)}
            disabled={importing}
          >
            <BookOpen className="mr-1 h-3.5 w-3.5" />
            {t("storySimulation.importToChapters")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={handleExport}
            disabled={exporting}
          >
            <Download className="mr-1 h-3.5 w-3.5" />
            {exporting ? t("storySimulation.exporting") : t("storySimulation.exportMd")}
          </Button>
          <Button variant="outline" size="sm" onClick={handleCopyAll}>
            {copied ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            {copied ? t("storySimulation.copied") : t("storySimulation.copyAll")}
          </Button>
        </div>
      </div>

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
                  onClick={() => openEditDialog(idx)}
                  title={t("storySimulation.editChapter")}
                  aria-label={t("storySimulation.editChapter")}
                >
                  <Pencil className="h-3.5 w-3.5" />
                </Button>
              </h3>
              <p className="whitespace-pre-wrap text-sm leading-relaxed">
                {chapter.content}
              </p>
              {chapter.rawContent && chapter.rawContent !== chapter.content && (
                <div className="mt-2 rounded bg-warning px-2 py-1 text-xs text-warning-foreground dark:bg-warning/30 dark:text-warning-foreground">
                  {t("storySimulation.editedBadge")}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* 导入确认对话框 */}
      <Dialog open={showImportDialog} onOpenChange={(open) => {
        if (!open) handleCloseDialog()
            /* v8 ignore start -- 台账 story-draft-view.tsx L288：该 Dialog 无 DialogTrigger，受控 open 只由 L224 按钮置 true，Radix 不会产出 onOpenChange(true) */
        else setShowImportDialog(true)
            /* v8 ignore stop */
      }}>
        <DialogContent className="max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {importResult ? t("storySimulation.importSuccess") : t("storySimulation.importDraftTitle")}
            </DialogTitle>
            {!importResult && (
              <DialogDescription>
                {t("storySimulation.importDesc")}
              </DialogDescription>
            )}
          </DialogHeader>

          {importResult ? (
            <div className="space-y-3 py-2">
              <div className="rounded-lg bg-success p-3 text-sm text-success-foreground dark:bg-success dark:text-success-foreground">
                <div className="font-medium">{t("storySimulation.importSuccessCount", { count: importResult.count })}</div>
                <div className="mt-1 text-xs opacity-80">
                  {t("storySimulation.chapterRange", {
                    start: importResult.startChapter,
                    end: importResult.startChapter + importResult.count - 1,
                  })}
                </div>
                {importResult.backedUpCount > 0 && (
                  <div className="mt-1 text-xs opacity-80">
                    {t("storySimulation.autoBackupCount", { count: importResult.backedUpCount })}
                  </div>
                )}
              </div>
              <div
                data-testid="story-draft-inbox-guidance"
                className="rounded-lg border border-border/60 bg-muted/40 p-3 text-xs text-muted-foreground"
              >
                {t("storySimulation.importDraftInboxGuidance", {
                  defaultValue:
                    "章节已存入待审草稿箱（.qm-drafts/），尚未覆盖正式章节。请前往草稿箱审阅并采纳后再写入正式章节库。",
                })}
              </div>
            </div>
          ) : (
            <div className="space-y-4 py-2">
              {/* 章节选择 */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium">{t("storySimulation.selectChapters")}</span>
                  <button
                    type="button"
                    onClick={toggleAll}
                    aria-label={allSelected ? t("storySimulation.deselectAll") : t("storySimulation.selectAll")}
                    className="text-xs text-primary hover:underline"
                  >
                    {allSelected ? t("storySimulation.deselectAll") : t("storySimulation.selectAll")}
                  </button>
                </div>
                <div className="max-h-48 space-y-1 overflow-y-auto rounded border p-2">
                  {draft.chapters.map((chapter, idx) => (
                    <label
                      key={`${chapter.title}-${idx}`}
                      className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 hover:bg-accent"
                    >
                      <input
                        type="checkbox"
                        checked={selectedIndices.includes(idx)}
                        onChange={() => toggleChapter(idx)}
                        className="h-4 w-4 rounded border-input text-primary focus:ring-primary"
                      />
                      <span className="flex-1 truncate text-sm">
                        {idx + 1}. {chapter.title}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {t("storySimulation.chapterWords", { count: chapter.content.length })}
                      </span>
                    </label>
                  ))}
                </div>
                <div className="text-xs text-muted-foreground">
                  {t("storySimulation.selectedChapters", {
                    selected: selectedIndices.length,
                    total: draft.chapters.length,
                  })}
                </div>
              </div>

              {/* 起始章节号 */}
              <div className="space-y-2">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoStartChapter}
                    onChange={(e) => {
                      setAutoStartChapter(e.target.checked)
                      if (e.target.checked && projectPath) {
                        void getNextChapterNumber(projectPath).then(setStartChapter)
                      }
                    }}
                    className="h-4 w-4 rounded border-input text-primary focus:ring-primary"
                  />
                  <span className="text-sm font-medium">
                    {t("storySimulation.autoStartChapter")}
                  </span>
                </label>
                {!autoStartChapter && (
                  <div className="flex items-center gap-2 pl-6">
                    <span className="text-sm text-muted-foreground">{t("storySimulation.startChapterLabel")}</span>
                    <Input
                      type="number"
                      min={1}
                      value={startChapter}
                      onChange={(e) => setStartChapter(Math.max(1, parseInt(e.target.value, 10) || 1))}
                      className="w-24"
                    />
                    <span className="text-xs text-muted-foreground">
                      {t("storySimulation.willStartAt", { chapter: startChapter })}
                    </span>
                  </div>
                )}
                {autoStartChapter && (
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
                    onChange={(e) => setOverwrite(e.target.checked)}
                    className="h-4 w-4 rounded border-input text-primary focus:ring-primary"
                  />
                  <span className="text-sm font-medium">
                    {t("storySimulation.overwriteFiles")}
                  </span>
                </label>
                {overwrite && (
                  <p className="pl-6 text-xs text-success-foreground">
                    {t("storySimulation.overwriteBackupHint")}
                  </p>
                )}
                {!overwrite && (
                  <p className="pl-6 text-xs text-warning-foreground">
                    {t("storySimulation.overwriteWarnHint")}
                  </p>
                )}
              </div>
            </div>
          )}

          <DialogFooter>
            {importResult ? (
              <>
                <Button variant="outline" onClick={handleCloseDialog}>
                  {t("storySimulation.stayHere")}
                </Button>
                <Button onClick={handleGoToChapters}>
                  {t("storySimulation.goToChapters")}
                </Button>
              </>
            ) : importing && importProgress ? (
              <div className="w-full space-y-2">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span className="truncate">{t("storySimulation.importingChapter", { title: importProgress.title })}</span>
                  <span className="shrink-0">{importProgress.current}/{importProgress.total}</span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary transition-all duration-300"
                    style={{ width: `${(importProgress.current / importProgress.total) * 100}%` }}
                  />
                </div>
              </div>
            ) : (
              <>
                <Button
                  variant="outline"
                  onClick={handleCloseDialog}
                  disabled={importing}
                >
                  {t("storySimulation.cancel")}
                </Button>
                <Button onClick={handleImport} disabled={importing || selectedIndices.length === 0}>
                  {importing && importProgress
                    ? t("storySimulation.importingCount", { current: importProgress.current, total: importProgress.total })
                    : importing
                      ? t("storySimulation.importing")
                      : t("storySimulation.confirmImportCount", { count: selectedIndices.length })}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 编辑章节对话框 */}
      <Dialog open={editingChapterIdx !== null} onOpenChange={(open) => {
        if (!open) cancelEdit()
      }}>
        <DialogContent className="max-h-[90vh] max-w-3xl">
          <DialogHeader>
            <DialogTitle>{t("storySimulation.editChapter")}</DialogTitle>
            <DialogDescription>
              {t("storySimulation.editChapterDesc")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-muted-foreground">{t("storySimulation.chapterTitleLabel")}</label>
              <Input
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                className="text-sm"
              />
            </div>
            <div>
              <div className="mb-1 flex items-center justify-between">
                <label className="text-xs font-medium text-muted-foreground">{t("storySimulation.chapterContentLabel")}</label>
                <span className="text-xs text-muted-foreground">
                  {t("storySimulation.wordCount", { count: editContent.length })}
                </span>
              </div>
              <Textarea
                value={editContent}
                onChange={(e) => setEditContent(e.target.value)}
                className="min-h-[50vh] text-sm leading-relaxed"
                autoFocus
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={cancelEdit}>
              {t("storySimulation.discard")}
            </Button>
            <Button onClick={saveEdit}>
              <Save className="mr-1 h-3.5 w-3.5" />
              {t("storySimulation.saveChanges")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
