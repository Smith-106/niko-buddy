// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * scene-beats-view.tsx — 「场景细纲（6 要素 Beat Sheet）」结构化编排工作台。
 *
 * 严格遵守 QMAI 单写手与零第二真源边界：
 * - 所有场景细纲直接读写 `.novel/outline-model.json`（`loadOutlineModel` / `saveOutlineModel`）
 * - 保存时自动同步 `prose.scenes`，供写前上下文（`chapterOutlineDataSource`）消费
 * - 零硬编码 CJK；支持从现有大纲 Markdown 候选导入后再由作者显式保存
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  FileDown,
  ListTree,
  Plus,
  RefreshCw,
  Save,
  Search,
  Sparkles,
} from "lucide-react"
import { listDirectory, readFile } from "@/commands/fs"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { useWikiStore } from "@/stores/wiki-store"
import { logger, todayStamp, toErrorMessage } from "@/lib/utils"
import { extractChapterNumber, findChapterFileByNumber, flattenMdFiles, isDraftChapterFile } from "@/lib/novel/chapter"
import { assessBeatSheetCompleteness, createEmptySceneBeat, emptyOutlineModel, loadOutlineModel, parseOutlineMarkdownToModel, saveOutlineModel, upsertChapterSceneBeats, type BeatSheetAssessment, type OutlineModel, type OutlineModelLoadResult, type OutlineSceneBeat } from "@/lib/novel/director"
import {
  buildBeatChapterSummaries,
  buildFourBeatTemplate,
  duplicateSceneBeat,
  filterBeatChapterSummaries,
  mergeImportedOutlinePreservingBeats,
  removeSceneBeat,
  reorderSceneBeats,
  updateSceneBeatAt,
  type DiskChapterMeta,
  type SceneBeatChapterSummary,
} from "./scene-beats-model"
import { SceneBeatCard } from "./scene-beats-card"

export interface SceneBeatsViewProps {
  readonly outlineLoader?: (projectPath: string) => Promise<OutlineModelLoadResult>
  readonly outlineSaver?: (projectPath: string, model: OutlineModel) => Promise<unknown>
  readonly chapterFilesLoader?: (projectPath: string) => Promise<DiskChapterMeta[]>
  readonly outlineMarkdownLoader?: (projectPath: string) => Promise<string | null>
}

async function defaultLoadChapterFiles(projectPath: string): Promise<DiskChapterMeta[]> {
  try {
    const tree = await listDirectory(`${projectPath}/wiki/chapters`)
    const files = flattenMdFiles(tree).filter((f) => !isDraftChapterFile(f.name))
    const metas: DiskChapterMeta[] = []
    for (const file of files) {
      const chNum = extractChapterNumber(file.name)
      if (!chNum || chNum <= 0) continue
      const title = file.name.replace(/\.md$/i, "")
      metas.push({ chapter: chNum, title, filePath: file.path })
    }
    return metas.sort((a, b) => a.chapter - b.chapter)
  } catch (err) {
    logger.warn("SceneBeatsView", "list chapter files fallback empty", { error: toErrorMessage(err) })
    return []
  }
}

async function defaultLoadOutlineMarkdown(projectPath: string): Promise<string | null> {
  // 优先探测 QMAI 主大纲目录 `wiki/outlines/`（对齐 context-engine-outline.ts:141）
  try {
    const tree = await listDirectory(`${projectPath}/wiki/outlines`)
    const files = flattenMdFiles(tree)
      .filter((f) => !isDraftChapterFile(f.name) && !/\.bak\b|backup/i.test(f.name))
      .sort((a, b) => {
        const score = (name: string) => (/^(outline|总大纲|全书大纲)/i.test(name) ? 0 : 1)
        return score(a.name) - score(b.name) || a.name.localeCompare(b.name)
      })
    const chunks: string[] = []
    for (const file of files.slice(0, 40)) {
      try {
        const text = await readFile(file.path)
        if (text.trim()) chunks.push(text.trim())
      } catch (err) {
        logger.warn("SceneBeatsView", "read outline file in wiki/outlines skipped", {
          path: file.path,
          error: toErrorMessage(err),
        })
      }
    }
    if (chunks.length > 0) return chunks.join("\n\n")
  } catch (err) {
    logger.warn("SceneBeatsView", "probe wiki/outlines directory skipped", {
      error: toErrorMessage(err),
    })
  }

  const candidates = [
    `${projectPath}/wiki/outline/outline.md`,
    `${projectPath}/wiki/outline.md`,
    `${projectPath}/sources/outline.md`,
  ]
  for (const candidate of candidates) {
    try {
      const text = await readFile(candidate)
      if (text.trim()) return text
    } catch (err) {
      logger.warn("SceneBeatsView", "probe outline markdown candidate skipped", {
        path: candidate,
        error: toErrorMessage(err),
      })
    }
  }
  return null
}

function BeatDiagnosticsBar({ assessment }: { readonly assessment: BeatSheetAssessment }) {
  const { t } = useTranslation()
  const pct = Math.round(assessment.filledRatio * 100)
  const healthy = assessment.diagnostics.length === 0 && assessment.beatCount > 0
  return (
    <div
      data-testid="scene-beats-diagnostics"
      className={`editorial-paper-sheet flex flex-col gap-2 border px-3.5 py-2.5 text-xs ${
        healthy ? "border-success/40 bg-success/5" : "border-border/80"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
            {healthy ? (
              <CheckCircle2 className="h-3.5 w-3.5 text-success-foreground" />
            ) : (
              <AlertTriangle className="h-3.5 w-3.5 text-warning-foreground" />
            )}
            <span>{t("visualStudio.sceneBeats.completenessLabel", { percent: pct })}</span>
          </span>
          <span className="tabular-nums text-muted-foreground">
            {t("visualStudio.sceneBeats.beatCountSummary", {
              complete: assessment.completeBeatCount,
              total: assessment.beatCount,
            })}
          </span>
          {assessment.totalTargetWords > 0 && (
            <span className="tabular-nums text-muted-foreground">
              {t("visualStudio.sceneBeats.wordBudgetSummary", { words: assessment.totalTargetWords })}
            </span>
          )}
        </div>
        <div className="h-1.5 w-28 overflow-hidden rounded-full bg-muted">
          <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
        </div>
      </div>

      {assessment.diagnostics.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {assessment.diagnostics.slice(0, 5).map((diag, idx) => (
            <span
              key={`${diag.code}-${diag.beatIndex ?? idx}`}
              className="rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-[11px] text-warning-foreground"
            >
              {diag.code === "empty"
                ? t("visualStudio.sceneBeats.diagEmpty")
                : diag.code === "missing_cliffhanger"
                  ? t("visualStudio.sceneBeats.diagMissingCliffhanger")
                  : diag.code === "weak_transition"
                    ? t("visualStudio.sceneBeats.diagWeakTransition", { index: (diag.beatIndex ?? 0) + 1 })
                    : t("visualStudio.sceneBeats.diagMissingFields", {
                        index: (diag.beatIndex ?? 0) + 1,
                        count: diag.missingFields?.length ?? 0,
                      })}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

function AddChapterMiniForm({
  defaultChapter,
  onConfirm,
  onCancel,
}: {
  readonly defaultChapter: number
  readonly onConfirm: (chapter: number, volume: number, title: string) => void
  readonly onCancel: () => void
}) {
  const { t } = useTranslation()
  const [chapterNum, setChapterNum] = useState(String(defaultChapter))
  const [volumeNum, setVolumeNum] = useState("1")
  const [title, setTitle] = useState("")

  const handleConfirm = () => {
    const ch = Number.parseInt(chapterNum, 10)
    const vol = Number.parseInt(volumeNum, 10)
    if (!Number.isFinite(ch) || ch <= 0) return
    onConfirm(ch, Number.isFinite(vol) && vol > 0 ? vol : 1, title.trim())
  }

  return (
    <div data-testid="scene-beats-add-chapter-form" className="flex flex-col gap-2 rounded-lg border border-border bg-background/80 p-2.5 text-xs">
      <div className="grid grid-cols-2 gap-1.5">
        <input type="number" min={1} data-testid="new-chapter-volume" value={volumeNum} onChange={(e) => setVolumeNum(e.target.value)} placeholder={t("visualStudio.sceneBeats.fieldVolume")} className="rounded border border-border bg-background px-2 py-1 text-xs tabular-nums" />
        <input type="number" min={1} data-testid="new-chapter-number" value={chapterNum} onChange={(e) => setChapterNum(e.target.value)} placeholder={t("visualStudio.sceneBeats.fieldChapterNumber")} className="rounded border border-border bg-background px-2 py-1 text-xs tabular-nums" />
      </div>
      <input type="text" data-testid="new-chapter-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t("visualStudio.sceneBeats.fieldChapterTitlePlaceholder")} className="rounded border border-border bg-background px-2 py-1 text-xs" />
      <div className="flex justify-end gap-1.5">
        <button type="button" onClick={onCancel} className="rounded border border-border px-2 py-0.5 text-[11px] text-muted-foreground">
          {t("common.cancel")}
        </button>
        <button type="button" data-testid="new-chapter-confirm" onClick={handleConfirm} className="rounded bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground">
          {t("common.confirm")}
        </button>
      </div>
    </div>
  )
}

function SceneBeatsChapterRail({
  chapters,
  nextDefaultChapter,
  selectedChapter,
  searchQuery,
  importing,
  writeLocked,
  onSearchChange,
  onSelectChapter,
  onAddChapter,
  onImportOutline,
}: {
  readonly chapters: readonly SceneBeatChapterSummary[]
  readonly nextDefaultChapter: number
  readonly selectedChapter: number | null
  readonly searchQuery: string
  readonly importing: boolean
  readonly writeLocked: boolean
  readonly onSearchChange: (q: string) => void
  readonly onSelectChapter: (chapter: number) => void
  readonly onAddChapter: (chapter: number, volume: number, title: string) => void
  readonly onImportOutline: () => void
}) {
  const { t } = useTranslation()
  const [adding, setAdding] = useState(false)

  return (
    <aside
      data-testid="scene-beats-chapter-rail"
      className="editorial-paper-sheet flex w-full shrink-0 flex-col gap-2.5 p-3 @[680px]/main:w-72"
    >
      <div className="flex items-center justify-between gap-1.5">
        <span className="text-xs font-semibold text-foreground">{t("visualStudio.sceneBeats.chapterListTitle")}</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="scene-beats-import-outline"
            disabled={importing || writeLocked}
            onClick={onImportOutline}
            title={t("visualStudio.sceneBeats.importOutlineTooltip")}
            className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            <FileDown className="h-3 w-3" />
            <span>{t("visualStudio.sceneBeats.importOutline")}</span>
          </button>
          <button
            type="button"
            data-testid="scene-beats-add-chapter-btn"
            disabled={writeLocked}
            onClick={() => setAdding((prev) => !prev)}
            className="inline-flex items-center gap-1 rounded-md bg-primary px-2 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            <Plus className="h-3 w-3" />
            <span>{t("visualStudio.sceneBeats.addChapter")}</span>
          </button>
        </div>
      </div>

      {adding && (
        <AddChapterMiniForm
          defaultChapter={nextDefaultChapter}
          onConfirm={(ch, vol, title) => {
            onAddChapter(ch, vol, title)
            setAdding(false)
          }}
          onCancel={() => setAdding(false)}
        />
      )}

      <label className="relative flex items-center">
        <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground" />
        <input
          type="search"
          aria-label={t("visualStudio.sceneBeats.searchChaptersPlaceholder")}
          data-testid="scene-beats-search"
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder={t("visualStudio.sceneBeats.searchChaptersPlaceholder")}
          className="w-full rounded-full border border-border/80 bg-background py-1 pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
        />
      </label>

      <div className="subtle-scroll flex max-h-[32rem] flex-col gap-1 overflow-y-auto @[680px]/main:max-h-none @[680px]/main:flex-1">
        {chapters.length === 0 ? (
          <p className="py-6 text-center text-xs text-muted-foreground">{t("visualStudio.sceneBeats.emptyChaptersHint")}</p>
        ) : (
          chapters.map((ch) => {
            const active = selectedChapter === ch.chapter
            const pct = Math.round(ch.assessment.filledRatio * 100)
            return (
              <button
                key={ch.chapter}
                type="button"
                data-testid={`scene-beats-chapter-${ch.chapter}`}
                onClick={() => onSelectChapter(ch.chapter)}
                className={`flex flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                  active
                    ? "border-primary/50 bg-primary/10 text-foreground"
                    : "border-transparent bg-background/50 text-foreground hover:border-border/80 hover:bg-accent/40"
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-xs font-medium">
                  <span className="truncate">Ch.{ch.chapter} {ch.title}</span>
                  <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                    {t("visualStudio.sceneBeats.beatsCountPill", { count: ch.beats.length })}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                  <span className="truncate">{ch.goal || t("visualStudio.sceneBeats.noGoalYet")}</span>
                  {ch.beats.length > 0 && <span className="shrink-0 tabular-nums">{pct}%</span>}
                </div>
              </button>
            )
          })
        )}
      </div>
    </aside>
  )
}

function SceneBeatsLoadErrorState({
  loadError,
  onRetry,
}: {
  readonly loadError: string
  readonly onRetry: () => void
}) {
  const { t } = useTranslation()
  return (
    <div
      role="alert"
      data-testid="scene-beats-load-error"
      className="editorial-paper-sheet flex flex-col items-center justify-center gap-3 border border-destructive/40 bg-destructive/5 p-8 text-center"
    >
      <AlertTriangle className="h-6 w-6 text-destructive" />
      <p className="text-sm font-semibold text-destructive">{t("visualStudio.sceneBeats.loadErrorTitle")}</p>
      <p className="max-w-lg text-xs text-muted-foreground">{loadError}</p>
      <button
        type="button"
        data-testid="scene-beats-retry-load"
        onClick={onRetry}
        className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-1.5 text-xs font-medium text-foreground hover:bg-accent"
      >
        <RefreshCw className="h-3.5 w-3.5" />
        <span>{t("visualStudio.sceneBeats.retryLoad")}</span>
      </button>
    </div>
  )
}

function useSceneBeatsWorkspace(
  projectPath: string,
  dataVersion: number,
  outlineLoader: (projectPath: string) => Promise<OutlineModelLoadResult>,
  chapterFilesLoader: (projectPath: string) => Promise<DiskChapterMeta[]>,
  onResetProjectUi: () => void,
) {
  const [model, setModel] = useState<OutlineModel | null>(null)
  const [diskChapters, setDiskChapters] = useState<DiskChapterMeta[]>([])
  const [selectedChapter, setSelectedChapter] = useState<number | null>(null)
  const [draftVolume, setDraftVolume] = useState(1)
  const [draftTitle, setDraftTitle] = useState("")
  const [draftPov, setDraftPov] = useState("")
  const [draftGoal, setDraftGoal] = useState("")
  const [draftBeats, setDraftBeats] = useState<OutlineSceneBeat[]>([])
  const [chapterDirty, setChapterDirty] = useState(false)
  const [modelDirty, setModelDirty] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)

  const mountedRef = useRef(true)
  const activeProjectPathRef = useRef(projectPath)
  const contextEpochRef = useRef(0)
  const loadedPathRef = useRef<string | null>(null)
  const selectedChapterRef = useRef<number | null>(null)
  const dirtyRef = useRef(false)
  const onResetRef = useRef(onResetProjectUi)

  activeProjectPathRef.current = projectPath
  selectedChapterRef.current = selectedChapter
  dirtyRef.current = chapterDirty || modelDirty
  onResetRef.current = onResetProjectUi

  const syncDraftFromSummary = useCallback((summary: SceneBeatChapterSummary | undefined) => {
    setDraftVolume(summary?.volume ?? 1)
    setDraftTitle(summary?.title ?? "")
    setDraftPov(summary?.pov ?? "")
    setDraftGoal(summary?.goal ?? "")
    setDraftBeats(
      summary ? summary.beats.map((b) => ({ ...b, ...(b.characters ? { characters: [...b.characters] } : {}) })) : [],
    )
    setChapterDirty(false)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      contextEpochRef.current += 1
    }
  }, [])

  // 仅在切换项目时完全重置，避免保存触发 dataVersion 刷新时弹回第 1 章或丢失草稿
  useEffect(() => {
    loadedPathRef.current = null
    selectedChapterRef.current = null
    dirtyRef.current = false
    setModel(null)
    setDiskChapters([])
    setSelectedChapter(null)
    syncDraftFromSummary(undefined)
    setModelDirty(false)
    setLoadError(null)
    setSaveError(null)
    onResetRef.current()
    return () => { contextEpochRef.current += 1 }
  }, [projectPath, syncDraftFromSummary])

  useEffect(() => {
    if (!projectPath) { loadedPathRef.current = null; setLoading(false); return }
    let cancelled = false
    const startEpoch = contextEpochRef.current
    const isSameProjectRefresh = loadedPathRef.current === projectPath
    if (!isSameProjectRefresh) setLoading(true)

    Promise.all([outlineLoader(projectPath), chapterFilesLoader(projectPath)])
      .then(([res, disk]) => {
        if (cancelled || !mountedRef.current || contextEpochRef.current !== startEpoch) return
        if (res.error) {
          loadedPathRef.current = null
          setModel(null)
          setDiskChapters(disk)
          setLoadError(res.error)
          return
        }
        setLoadError(null)
        setDiskChapters(disk)
        if (isSameProjectRefresh && dirtyRef.current) return
        loadedPathRef.current = projectPath
        setModel(res.model)
        const summaries = buildBeatChapterSummaries(res.model, disk)
        const cur = selectedChapterRef.current
        const target = (cur !== null ? summaries.find((s) => s.chapter === cur) : undefined) ?? summaries[0]
        if (target) {
          setSelectedChapter(target.chapter)
          syncDraftFromSummary(target)
        }
      })
      .catch((err) => {
        if (cancelled || !mountedRef.current || contextEpochRef.current !== startEpoch) return
        const msg = toErrorMessage(err)
        logger.warn("SceneBeatsView", "load outline model failed", { error: msg })
        loadedPathRef.current = null
        setModel(null)
        setLoadError(msg)
      })
      .finally(() => {
        if (!cancelled && mountedRef.current && contextEpochRef.current === startEpoch) setLoading(false)
      })
    return () => { cancelled = true }
  }, [projectPath, dataVersion, reloadNonce, outlineLoader, chapterFilesLoader, syncDraftFromSummary])

  const retryLoad = useCallback(() => {
    loadedPathRef.current = null
    setLoadError(null)
    setReloadNonce((n) => n + 1)
  }, [])

  return {
    model, setModel, diskChapters, selectedChapter, setSelectedChapter,
    draftVolume, setDraftVolume, draftTitle, setDraftTitle, draftPov, setDraftPov,
    draftGoal, setDraftGoal, draftBeats, setDraftBeats,
    chapterDirty, setChapterDirty, modelDirty, setModelDirty,
    dirty: chapterDirty || modelDirty, dirtyRef,
    loading, loadError, saveError, setSaveError, retryLoad, syncDraftFromSummary,
    mountedRef, activeProjectPathRef, contextEpochRef,
  }
}

function SceneBeatsEditorHeader({
  chapterNumber,
  title,
  pov,
  goal,
  dirty,
  saving,
  onTitleChange,
  onPovChange,
  onGoalChange,
  onAddBeat,
  onApplyTemplate,
  onSave,
  onJumpWriting,
}: {
  readonly chapterNumber: number
  readonly title: string
  readonly pov: string
  readonly goal: string
  readonly dirty: boolean
  readonly saving: boolean
  readonly onTitleChange: (val: string) => void
  readonly onPovChange: (val: string) => void
  readonly onGoalChange: (val: string) => void
  readonly onAddBeat: () => void
  readonly onApplyTemplate: () => void
  readonly onSave: () => void
  readonly onJumpWriting: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="editorial-paper-sheet flex flex-col gap-3 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0 rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-semibold tabular-nums text-primary">
            Ch.{chapterNumber}
          </span>
          <input
            type="text"
            aria-label={t("visualStudio.sceneBeats.fieldChapterTitlePlaceholder")}
            data-testid="scene-beats-chapter-title-input"
            value={title}
            onChange={(e) => onTitleChange(e.target.value)}
            placeholder={t("visualStudio.sceneBeats.fieldChapterTitlePlaceholder")}
            className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-base font-semibold text-foreground hover:border-border focus:border-primary focus:bg-background focus:outline-none"
          />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button type="button" data-testid="scene-beats-apply-template" onClick={onApplyTemplate} className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-xs text-foreground hover:bg-accent/60">
            <Sparkles className="h-3.5 w-3.5 text-primary" />
            <span>{t("visualStudio.sceneBeats.applyFourBeatTemplate")}</span>
          </button>
          <button type="button" data-testid="scene-beats-add-beat" onClick={onAddBeat} className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-xs text-foreground hover:bg-accent/60">
            <Plus className="h-3.5 w-3.5" />
            <span>{t("visualStudio.sceneBeats.addBeat")}</span>
          </button>
          <button type="button" data-testid="scene-beats-jump-write" onClick={onJumpWriting} className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-xs text-foreground hover:bg-accent/60">
            <BookOpen className="h-3.5 w-3.5" />
            <span>{t("visualStudio.sceneBeats.goToWriting")}</span>
          </button>
          <button
            type="button"
            data-testid="scene-beats-save"
            disabled={saving || !dirty}
            onClick={onSave}
            className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" />
            <span>{t("visualStudio.sceneBeats.saveBeats")}</span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <label className="flex flex-col gap-1 text-[11px] sm:col-span-2">
          <span className="font-medium text-muted-foreground">{t("visualStudio.sceneBeats.chapterGoalLabel")}</span>
          <input
            type="text"
            data-testid="scene-beats-chapter-goal"
            value={goal}
            onChange={(e) => onGoalChange(e.target.value)}
            placeholder={t("visualStudio.sceneBeats.chapterGoalPlaceholder")}
            className="rounded-md border border-border/80 bg-background px-2.5 py-1.5 text-xs text-foreground focus:border-primary focus:outline-none"
          />
        </label>
        <label className="flex flex-col gap-1 text-[11px]">
          <span className="font-medium text-muted-foreground">{t("visualStudio.sceneBeats.chapterPovLabel")}</span>
          <input
            type="text"
            data-testid="scene-beats-chapter-pov"
            value={pov}
            onChange={(e) => onPovChange(e.target.value)}
            placeholder={t("visualStudio.sceneBeats.placeholderPov")}
            className="rounded-md border border-border/80 bg-background px-2.5 py-1.5 text-xs text-foreground focus:border-primary focus:outline-none"
          />
        </label>
      </div>
    </div>
  )
}

function useSceneBeatsChapterOps(
  ws: ReturnType<typeof useSceneBeatsWorkspace>,
  summaries: readonly SceneBeatChapterSummary[],
  setStatusNote: (note: string | null) => void,
  t: (key: string, opts?: Record<string, unknown>) => string,
) {
  const stashChapterDraftInMemory = useCallback(
    (baseModel: OutlineModel | null): OutlineModel | null => {
      if (!ws.chapterDirty || ws.selectedChapter === null) return baseModel
      return upsertChapterSceneBeats(baseModel ?? emptyOutlineModel(todayStamp()), {
        volume: ws.draftVolume,
        chapter: ws.selectedChapter,
        title: ws.draftTitle,
        pov: ws.draftPov,
        goal: ws.draftGoal,
        beats: ws.draftBeats,
        updatedAt: todayStamp(),
      })
    },
    [ws],
  )

  const handleSelectChapter = useCallback(
    (chNum: number) => {
      if (chNum === ws.selectedChapter) return
      let nextSummaries = summaries
      if (ws.chapterDirty) {
        const stashed = stashChapterDraftInMemory(ws.model)
        if (stashed) {
          ws.setModel(stashed)
          ws.setModelDirty(true)
          nextSummaries = buildBeatChapterSummaries(stashed, ws.diskChapters)
        }
      }
      ws.setSelectedChapter(chNum)
      ws.syncDraftFromSummary(nextSummaries.find((s) => s.chapter === chNum))
      setStatusNote(null)
    },
    [summaries, ws, stashChapterDraftInMemory, setStatusNote],
  )

  const handleAddChapter = useCallback(
    (chapter: number, volume: number, title: string) => {
      if (ws.loadError) return
      const stashed = stashChapterDraftInMemory(ws.model)
      const latestSummaries = stashed ? buildBeatChapterSummaries(stashed, ws.diskChapters) : summaries
      const existing = latestSummaries.find((s) => s.chapter === chapter)
      if (existing) {
        if (ws.chapterDirty && stashed) { ws.setModel(stashed); ws.setModelDirty(true) }
        ws.setSelectedChapter(chapter)
        ws.syncDraftFromSummary(existing)
        setStatusNote(t("visualStudio.sceneBeats.chapterAlreadyExistsSelected", { chapter }))
        return
      }
      const nextModel = upsertChapterSceneBeats(stashed ?? emptyOutlineModel(todayStamp()), {
        volume, chapter, title: title || `Ch.${chapter}`, beats: [], updatedAt: todayStamp(),
      })
      ws.setModel(nextModel)
      ws.setSelectedChapter(chapter)
      ws.setDraftVolume(volume)
      ws.setDraftTitle(title || `Ch.${chapter}`)
      ws.setDraftPov("")
      ws.setDraftGoal("")
      ws.setDraftBeats([])
      ws.setChapterDirty(false)
      ws.setModelDirty(true)
      setStatusNote(null)
    },
    [ws, summaries, stashChapterDraftInMemory, setStatusNote, t],
  )

  return { stashChapterDraftInMemory, handleSelectChapter, handleAddChapter }
}

function useSceneBeatsActions(params: {
  projectPath: string
  ws: ReturnType<typeof useSceneBeatsWorkspace>
  summaries: readonly SceneBeatChapterSummary[]
  outlineSaver: (projectPath: string, model: OutlineModel) => Promise<unknown>
  outlineMarkdownLoader: (projectPath: string) => Promise<string | null>
  bumpDataVersion: () => void
  setSelectedFile: (path: string | null) => void
  setActiveView: (view: "wiki") => void
  statusNote: string | null
  setStatusNote: (note: string | null) => void
  t: (key: string, opts?: Record<string, unknown>) => string
}) {
  const {
    projectPath, ws, summaries, outlineSaver, outlineMarkdownLoader,
    bumpDataVersion, setSelectedFile, setActiveView, statusNote, setStatusNote, t,
  } = params
  const [saving, setSaving] = useState(false)
  const [importing, setImporting] = useState(false)
  const chapterOps = useSceneBeatsChapterOps(ws, summaries, setStatusNote, t)

  useEffect(() => {
    setSaving(false)
    setImporting(false)
  }, [projectPath])

  const isContextActive = useCallback(
    (startEpoch: number, targetPath: string) =>
      ws.mountedRef.current && ws.contextEpochRef.current === startEpoch && ws.activeProjectPathRef.current === targetPath,
    [ws.mountedRef, ws.contextEpochRef, ws.activeProjectPathRef],
  )

  const handleImportOutline = useCallback(async () => {
    if (!projectPath || ws.loadError) return
    const startEpoch = ws.contextEpochRef.current
    const targetPath = projectPath
    ws.setSaveError(null)
    setImporting(true)
    try {
      const markdown = await outlineMarkdownLoader(targetPath)
      if (!isContextActive(startEpoch, targetPath)) return
      if (!markdown) { setStatusNote(t("visualStudio.sceneBeats.importNoOutlineFound")); return }
      const parsed = parseOutlineMarkdownToModel(markdown, { updatedAt: todayStamp() })
      if (parsed.signals.chapterCount === 0) { setStatusNote(t("visualStudio.sceneBeats.importNoChaptersParsed")); return }
      const merged = mergeImportedOutlinePreservingBeats(chapterOps.stashChapterDraftInMemory(ws.model), parsed.model, todayStamp())
      ws.setModel(merged)
      const nextSummaries = buildBeatChapterSummaries(merged, ws.diskChapters)
      const target =
        (ws.selectedChapter !== null ? nextSummaries.find((s) => s.chapter === ws.selectedChapter) : undefined) ?? nextSummaries[0]
      if (target) { ws.setSelectedChapter(target.chapter); ws.syncDraftFromSummary(target) }
      ws.setModelDirty(true)
      setStatusNote(t("visualStudio.sceneBeats.importCandidateReady", { count: nextSummaries.length }))
    } catch (err) {
      logger.warn("SceneBeatsView", "import outline markdown failed", { error: toErrorMessage(err) })
      if (isContextActive(startEpoch, targetPath)) ws.setSaveError(toErrorMessage(err))
    } finally {
      if (isContextActive(startEpoch, targetPath)) setImporting(false)
    }
  }, [projectPath, ws, outlineMarkdownLoader, isContextActive, chapterOps, setStatusNote, t])

  const handleSave = useCallback(async () => {
    if (!projectPath || ws.loadError || (ws.selectedChapter === null && !ws.model)) return
    const startEpoch = ws.contextEpochRef.current
    const targetPath = projectPath
    ws.setSaveError(null)
    setSaving(true)
    try {
      const nextModel =
        ws.selectedChapter !== null && (ws.chapterDirty || !ws.model)
          ? upsertChapterSceneBeats(ws.model ?? emptyOutlineModel(todayStamp()), {
              volume: ws.draftVolume, chapter: ws.selectedChapter, title: ws.draftTitle,
              pov: ws.draftPov, goal: ws.draftGoal, beats: ws.draftBeats, updatedAt: todayStamp(),
            })
          : (ws.model ?? emptyOutlineModel(todayStamp()))
      await outlineSaver(targetPath, nextModel)
      if (!isContextActive(startEpoch, targetPath)) return
      ws.dirtyRef.current = false
      ws.setModel(nextModel)
      ws.setChapterDirty(false)
      ws.setModelDirty(false)
      setStatusNote(t("visualStudio.sceneBeats.savedNotice"))
      bumpDataVersion()
    } catch (err) {
      logger.warn("SceneBeatsView", "saveOutlineModel failed", { error: toErrorMessage(err) })
      if (isContextActive(startEpoch, targetPath)) ws.setSaveError(toErrorMessage(err))
    } finally {
      if (isContextActive(startEpoch, targetPath)) setSaving(false)
    }
  }, [projectPath, ws, outlineSaver, bumpDataVersion, isContextActive, setStatusNote, t])

  const handleJumpWriting = useCallback(() => {
    if (!projectPath || ws.selectedChapter === null) return
    const startEpoch = ws.contextEpochRef.current
    const targetPath = projectPath
    const targetChapter = ws.selectedChapter
    void findChapterFileByNumber(targetPath, targetChapter)
      .then((filePath) => {
        if (!isContextActive(startEpoch, targetPath)) return
        if (!filePath) { setStatusNote(t("visualStudio.sceneBeats.chapterFileNotFound", { chapter: targetChapter })); return }
        setSelectedFile(filePath)
        setActiveView("wiki")
      })
      .catch((err) => {
        logger.warn("SceneBeatsView", "jump to chapter writing failed", { error: toErrorMessage(err) })
        if (isContextActive(startEpoch, targetPath)) setStatusNote(t("visualStudio.sceneBeats.chapterFileNotFound", { chapter: targetChapter }))
      })
  }, [projectPath, ws.selectedChapter, ws.contextEpochRef, isContextActive, setSelectedFile, setActiveView, setStatusNote, t])

  return {
    saving, importing, statusNote, setStatusNote,
    handleSelectChapter: chapterOps.handleSelectChapter,
    handleAddChapter: chapterOps.handleAddChapter,
    handleImportOutline, handleSave, handleJumpWriting,
  }
}

function SceneBeatsNoProject() {
  const { t } = useTranslation()
  return (
    <EditorialEmptyState
      testId="scene-beats-no-project"
      className="h-full"
      icon={<ListTree className="h-5 w-5" />}
      title={t("visualStudio.sceneBeats.title")}
      titleAs="h1"
      description={t("visualStudio.sceneBeats.noProject")}
    />
  )
}

function SceneBeatsEmptyChapter({ onCreateFirst }: { readonly onCreateFirst: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="editorial-paper-sheet flex min-h-full flex-1 flex-col">
      <EditorialEmptyState
        surface="plain"
        className="flex-1"
        icon={<BookOpen className="h-5 w-5" />}
        title={t("visualStudio.sceneBeats.noChapterSelectedTitle")}
        description={t("visualStudio.sceneBeats.noChapterSelectedDesc")}
        primaryAction={{
          label: t("visualStudio.sceneBeats.createFirstChapter"),
          onClick: onCreateFirst,
          icon: <Plus className="h-3.5 w-3.5" />,
        }}
      />
    </div>
  )
}

export function SceneBeatsView({
  outlineLoader = loadOutlineModel,
  outlineSaver = saveOutlineModel,
  chapterFilesLoader = defaultLoadChapterFiles,
  outlineMarkdownLoader = defaultLoadOutlineMarkdown,
}: SceneBeatsViewProps = {}) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setActiveView = useWikiStore((s) => s.setActiveView)

  const projectPath = project?.path ?? ""
  const [searchQuery, setSearchQuery] = useState("")
  const [statusNote, setStatusNote] = useState<string | null>(null)
  const handleResetProjectUi = useCallback(() => {
    setSearchQuery("")
    setStatusNote(null)
  }, [])
  const ws = useSceneBeatsWorkspace(projectPath, dataVersion, outlineLoader, chapterFilesLoader, handleResetProjectUi)

  const summaries = useMemo(() => buildBeatChapterSummaries(ws.model, ws.diskChapters), [ws.model, ws.diskChapters])
  const filteredSummaries = useMemo(() => filterBeatChapterSummaries(summaries, searchQuery), [summaries, searchQuery])
  const nextDefaultChapter = (summaries[summaries.length - 1]?.chapter ?? 0) + 1
  const assessment = useMemo(() => assessBeatSheetCompleteness(ws.draftBeats), [ws.draftBeats])
  const actions = useSceneBeatsActions({
    projectPath, ws, summaries, outlineSaver, outlineMarkdownLoader, bumpDataVersion, setSelectedFile, setActiveView,
    statusNote, setStatusNote, t,
  })

  const mutateBeats = (next: OutlineSceneBeat[]) => {
    ws.setDraftBeats(next)
    ws.setChapterDirty(true)
    setStatusNote(null)
  }

  if (!project) return <SceneBeatsNoProject />

  const applyTemplate = () =>
    mutateBeats(
      buildFourBeatTemplate(ws.selectedChapter ?? 1, {
        hookTitle: t("visualStudio.sceneBeats.templateHookTitle"),
        escalationTitle: t("visualStudio.sceneBeats.templateEscalationTitle"),
        turningTitle: t("visualStudio.sceneBeats.templateTurningTitle"),
        cliffhangerTitle: t("visualStudio.sceneBeats.templateCliffhangerTitle"),
      }),
    )

  return (
    <div data-testid="scene-beats-view" className="@container/main flex h-full flex-col gap-3 overflow-hidden p-4 sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-2 border-b border-border/65 pb-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <ListTree className="h-5 w-5 shrink-0 text-primary" />
            <h1 className="text-lg font-semibold tracking-tight text-foreground">{t("visualStudio.sceneBeats.title")}</h1>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{t("visualStudio.sceneBeats.subtitle")}</p>
        </div>
        {actions.statusNote && (
          <span role="status" className="rounded-full border border-primary/35 bg-primary/10 px-3 py-1 text-xs text-primary">
            {actions.statusNote}
          </span>
        )}
      </header>

      {ws.saveError && (
        <div role="alert" data-testid="scene-beats-save-error" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {ws.saveError}
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col gap-4 @[680px]/main:flex-row">
        <SceneBeatsChapterRail
          chapters={filteredSummaries}
          nextDefaultChapter={nextDefaultChapter}
          selectedChapter={ws.selectedChapter}
          searchQuery={searchQuery}
          importing={actions.importing}
          writeLocked={Boolean(ws.loadError)}
          onSearchChange={setSearchQuery}
          onSelectChapter={actions.handleSelectChapter}
          onAddChapter={actions.handleAddChapter}
          onImportOutline={() => { void actions.handleImportOutline() }}
        />

        <main className="subtle-scroll flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
          {ws.loading ? (
            <p role="status" className="py-10 text-center text-xs text-muted-foreground">{t("common.loading")}</p>
          ) : ws.loadError ? (
            <SceneBeatsLoadErrorState loadError={ws.loadError} onRetry={ws.retryLoad} />
          ) : ws.selectedChapter === null ? (
            <SceneBeatsEmptyChapter onCreateFirst={() => actions.handleAddChapter(1, 1, "")} />
          ) : (
            <>
              <SceneBeatsEditorHeader
                chapterNumber={ws.selectedChapter}
                title={ws.draftTitle}
                pov={ws.draftPov}
                goal={ws.draftGoal}
                dirty={ws.dirty}
                saving={actions.saving}
                onTitleChange={(val) => { ws.setDraftTitle(val); ws.setChapterDirty(true) }}
                onPovChange={(val) => { ws.setDraftPov(val); ws.setChapterDirty(true) }}
                onGoalChange={(val) => { ws.setDraftGoal(val); ws.setChapterDirty(true) }}
                onAddBeat={() => mutateBeats([...ws.draftBeats, createEmptySceneBeat(ws.selectedChapter ?? 1, ws.draftBeats.length)])}
                onApplyTemplate={applyTemplate}
                onSave={() => { void actions.handleSave() }}
                onJumpWriting={actions.handleJumpWriting}
              />
              <BeatDiagnosticsBar assessment={assessment} />
              {ws.draftBeats.length === 0 ? (
                <div className="editorial-paper-sheet flex flex-1 flex-col">
                  <EditorialEmptyState
                    surface="plain"
                    className="min-h-[220px] flex-1"
                    icon={<ListTree className="h-5 w-5" />}
                    title={t("visualStudio.sceneBeats.emptyBeatsTitle")}
                    description={t("visualStudio.sceneBeats.emptyBeatsDesc")}
                  />
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  {ws.draftBeats.map((beat, idx) => (
                    <SceneBeatCard
                      key={beat.id}
                      beat={beat}
                      index={idx}
                      total={ws.draftBeats.length}
                      onChange={(patch) => mutateBeats(updateSceneBeatAt(ws.draftBeats, idx, patch))}
                      onMoveUp={() => mutateBeats(reorderSceneBeats(ws.draftBeats, idx, idx - 1))}
                      onMoveDown={() => mutateBeats(reorderSceneBeats(ws.draftBeats, idx, idx + 1))}
                      onDuplicate={() => mutateBeats(duplicateSceneBeat(ws.draftBeats, idx, ws.selectedChapter ?? 1))}
                      onRemove={() => mutateBeats(removeSceneBeat(ws.draftBeats, idx))}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </main>
      </div>
    </div>
  )
}
