// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * revision-impact-view.tsx — 「改稿影响推演（Ripple Impact）」交互工作台。
 *
 * 严格遵循 QMAI 零第二真源与 Draft-first 安全红线：
 * - 只读扫描现有章节、结构化大纲、伏笔、支线、人物状态、物品台账与正史边；
 * - 实时调用 G4 `analyzeEditImpact` + `buildBoundedReplanDraft` 产出待审草案；
 * - 绝不直接改写正式章节正文或正式大纲。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Activity, RefreshCw, Sparkles } from "lucide-react"
import { listDirectory, readFile } from "@/commands/fs"
import { EditorialEmptyState } from "@/components/ui/editorial-empty-state"
import { EditorialStudioBody } from "@/components/ui/editorial-studio-shell"
import { useWikiStore } from "@/stores/wiki-store"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"
import { loadSubplotBoard, queryCanonEdges, type CanonFact, type RawCanonEdge } from "@/lib/novel/canon"
import { extractChapterNumber, findChapterFileByNumber, flattenMdFiles, isDraftChapterFile } from "@/lib/novel/chapter"
import { loadCharacterStates } from "@/lib/novel/character"
import { loadOutlineModel } from "@/lib/novel/director"
import { loadForeshadowingTracker, loadResourceLedger } from "@/lib/novel/memory"
import {
  extractSuggestedChapterEntities,
  formatReplanChecklistMarkdown,
  parseCustomTerms,
  runRevisionImpactSimulation,
  type ImpactSimulationMode,
  type ProjectChapterDoc,
  type RevisionImpactBundle,
  type RippleImpactTab,
} from "./revision-impact-model"
import {
  BoundedReplanDraftPanel,
  RevisionImpactKpiBar,
  RippleCanonPanel,
  RippleChaptersPanel,
  RippleThreadsPanel,
} from "./revision-impact-panels"

export interface RevisionImpactViewProps {
  readonly bundleLoader?: (projectPath: string) => Promise<RevisionImpactBundle>
}

const EMPTY_BUNDLE: RevisionImpactBundle = {
  chapters: [],
  outlineChapters: [],
  foreshadows: [],
  subplots: [],
  characters: [],
  resources: [],
  canonEdges: [],
}

async function scanProjectChapterDocs(projectPath: string): Promise<ProjectChapterDoc[]> {
  try {
    const tree = await listDirectory(`${projectPath}/wiki/chapters`)
    const files = flattenMdFiles(tree).filter((file) => !isDraftChapterFile(file.name))
    const docs: ProjectChapterDoc[] = []
    for (const file of files) {
      const chNum = extractChapterNumber(file.name)
      if (!chNum || chNum <= 0) continue
      try {
        const content = await readFile(file.path)
        const title = file.name.replace(/\.md$/i, "")
        docs.push({ chapterNumber: chNum, title, path: file.path, content })
      } catch (err) {
        logger.warn("RevisionImpactView", "skip unreadable chapter", {
          path: file.path,
          error: toErrorMessage(err),
        })
      }
    }
    return docs.sort((a, b) => a.chapterNumber - b.chapterNumber)
  } catch (err) {
    logger.warn("RevisionImpactView", "list chapter files failed", { error: toErrorMessage(err) })
    return []
  }
}

function mapCanonFactToEdge(fact: CanonFact): RawCanonEdge {
  return {
    id: fact.id,
    source_id: fact.sourceId,
    target_id: fact.targetId,
    predicate: fact.predicate,
    edge_kind: fact.edgeKind,
    valid_at: fact.validAt ?? null,
    invalid_at: fact.invalidAt ?? null,
    reference_time: fact.referenceTime ?? null,
    revealed_at: fact.revealedAt ?? null,
    confidence: fact.confidence ?? null,
    source_chapter: fact.sourceChapter ?? null,
    beat_label: fact.beatLabel ?? null,
    beat_hit: fact.beatHit ?? null,
  }
}

async function loadDefaultImpactBundle(projectPath: string): Promise<RevisionImpactBundle> {
  const [chaptersRes, outlineRes, foreshadowRes, subplotRes, charRes, resourceRes, canonRes] =
    await Promise.allSettled([
      scanProjectChapterDocs(projectPath),
      loadOutlineModel(projectPath),
      loadForeshadowingTracker(projectPath),
      loadSubplotBoard(projectPath),
      loadCharacterStates(projectPath),
      loadResourceLedger(projectPath),
      isTauri() ? queryCanonEdges(projectPath, {}) : Promise.resolve([] as CanonFact[]),
    ])

  const outlineChapters =
    outlineRes.status === "fulfilled" && outlineRes.value.model
      ? outlineRes.value.model.volumes.flatMap((v) => v.chapters)
      : []

  const canonEdges =
    canonRes.status === "fulfilled" && Array.isArray(canonRes.value)
      ? canonRes.value.map(mapCanonFactToEdge)
      : []

  return {
    chapters: chaptersRes.status === "fulfilled" ? chaptersRes.value : [],
    outlineChapters,
    foreshadows: foreshadowRes.status === "fulfilled" ? foreshadowRes.value.items : [],
    subplots: subplotRes.status === "fulfilled" ? subplotRes.value.items : [],
    characters: charRes.status === "fulfilled" ? charRes.value.characters : [],
    resources: resourceRes.status === "fulfilled" ? resourceRes.value.entries : [],
    canonEdges,
  }
}

function SuggestedEntityChips({
  mode,
  editedDraftText,
  suggestedEntities,
  activeTerms,
  onToggleSuggestedTerm,
  onSimulateDeleteEntity,
}: {
  readonly mode: ImpactSimulationMode
  readonly editedDraftText: string
  readonly suggestedEntities: readonly string[]
  readonly activeTerms: ReadonlySet<string>
  readonly onToggleSuggestedTerm: (term: string) => void
  readonly onSimulateDeleteEntity: (term: string) => void
}) {
  const { t } = useTranslation()
  if (suggestedEntities.length === 0) return null
  const lowerDraft = editedDraftText.toLowerCase()
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
        <Sparkles className="h-3 w-3 text-primary" aria-hidden="true" />
        {t("visualStudio.revisionImpact.suggestedEntitiesLabel")}
      </span>
      {suggestedEntities.map((name) => {
        const selected =
          mode === "chapter_edit"
            ? !lowerDraft.includes(name.toLowerCase())
            : activeTerms.has(name.toLowerCase())
        return (
          <button
            key={name}
            type="button"
            aria-pressed={selected}
            data-testid={`revision-impact-chip-${name}`}
            onClick={() =>
              mode === "chapter_edit"
                ? onSimulateDeleteEntity(name)
                : onToggleSuggestedTerm(name)
            }
            className={`rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
              selected
                ? "border-primary bg-primary/15 font-medium text-primary"
                : "border-border/80 bg-background text-muted-foreground hover:border-primary/50 hover:text-foreground"
            }`}
          >
            {name}
          </button>
        )
      })}
    </div>
  )
}

function ImpactSimulatorControls({
  mode,
  chapters,
  sourceChapterNumber,
  editedDraftText,
  termsInput,
  suggestedEntities,
  onModeChange,
  onSelectChapter,
  onEditedDraftChange,
  onTermsInputChange,
  onToggleSuggestedTerm,
  onSimulateDeleteEntity,
}: {
  readonly mode: ImpactSimulationMode
  readonly chapters: readonly ProjectChapterDoc[]
  readonly sourceChapterNumber: number
  readonly editedDraftText: string
  readonly termsInput: string
  readonly suggestedEntities: readonly string[]
  readonly onModeChange: (mode: ImpactSimulationMode) => void
  readonly onSelectChapter: (chapterNumber: number) => void
  readonly onEditedDraftChange: (text: string) => void
  readonly onTermsInputChange: (raw: string) => void
  readonly onToggleSuggestedTerm: (term: string) => void
  readonly onSimulateDeleteEntity: (term: string) => void
}) {
  const { t } = useTranslation()
  const activeTerms = useMemo(() => new Set(parseCustomTerms(termsInput).map((x) => x.toLowerCase())), [termsInput])

  return (
    <section
      data-testid="revision-impact-controls"
      className="editorial-paper-sheet flex flex-col gap-3 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="inline-flex rounded-full border border-border/80 bg-secondary/60 p-0.5 text-xs">
          <button
            type="button"
            data-testid="revision-impact-mode-setting"
            onClick={() => onModeChange("setting_term")}
            className={`rounded-full px-3 py-1 font-medium transition-colors ${
              mode === "setting_term"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {t("visualStudio.revisionImpact.modeSettingTerm")}
          </button>
          <button
            type="button"
            data-testid="revision-impact-mode-chapter"
            onClick={() => onModeChange("chapter_edit")}
            className={`rounded-full px-3 py-1 font-medium transition-colors ${
              mode === "chapter_edit"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {t("visualStudio.revisionImpact.modeChapterEdit")}
          </button>
        </div>

        <label className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="shrink-0">{t("visualStudio.revisionImpact.sourceChapterLabel")}</span>
          {chapters.length > 0 ? (
            <select
              data-testid="revision-impact-chapter-select"
              value={sourceChapterNumber}
              onChange={(e) => onSelectChapter(Number(e.target.value))}
              className="min-w-0 max-w-full flex-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground"
            >
              {chapters.map((ch) => (
                <option key={ch.chapterNumber} value={ch.chapterNumber}>
                  Ch.{ch.chapterNumber} · {ch.title}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="number"
              min={1}
              data-testid="revision-impact-chapter-input"
              value={sourceChapterNumber}
              onChange={(e) => onSelectChapter(Math.max(1, Number(e.target.value) || 1))}
              className="w-20 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
            />
          )}
        </label>
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor="revision-impact-terms-input" className="text-xs font-medium text-foreground">
          {t("visualStudio.revisionImpact.termsLabel")}
        </label>
        <input
          id="revision-impact-terms-input"
          type="text"
          data-testid="revision-impact-terms-input"
          value={termsInput}
          onChange={(e) => onTermsInputChange(e.target.value)}
          placeholder={t("visualStudio.revisionImpact.termsPlaceholder")}
          className="w-full rounded-lg border border-border bg-background px-3 py-1.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      </div>

      <SuggestedEntityChips
        mode={mode}
        editedDraftText={editedDraftText}
        suggestedEntities={suggestedEntities}
        activeTerms={activeTerms}
        onToggleSuggestedTerm={onToggleSuggestedTerm}
        onSimulateDeleteEntity={onSimulateDeleteEntity}
      />

      {mode === "chapter_edit" ? (
        <div className="flex flex-col gap-1.5">
          <label htmlFor="revision-impact-draft-textarea" className="text-xs font-medium text-foreground">
            {t("visualStudio.revisionImpact.draftEditorLabel")}
          </label>
          <textarea
            id="revision-impact-draft-textarea"
            data-testid="revision-impact-draft-textarea"
            rows={4}
            value={editedDraftText}
            onChange={(e) => onEditedDraftChange(e.target.value)}
            placeholder={t("visualStudio.revisionImpact.draftEditorPlaceholder")}
            className="w-full rounded-lg border border-border bg-background p-2.5 font-mono text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </div>
      ) : null}
    </section>
  )
}

function useImpactBundleLoader(
  projectPath: string | null,
  dataVersion: number,
  reloadNonce: number,
  bundleLoader: RevisionImpactViewProps["bundleLoader"],
  onProjectReset: () => void,
  onSeedChapter: (loaded: RevisionImpactBundle, projectChanged: boolean) => void,
) {
  const [bundle, setBundle] = useState<RevisionImpactBundle>(EMPTY_BUNDLE)
  const [loading, setLoading] = useState(false)
  const [loadErrorMsg, setLoadErrorMsg] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const activeProjectPathRef = useRef<string | null>(projectPath)
  const lastProjectPathRef = useRef<string | null>(projectPath)
  const projectEpochRef = useRef(0)
  const loadSeqRef = useRef(0)
  const onResetRef = useRef(onProjectReset)
  onResetRef.current = onProjectReset
  const onSeedRef = useRef(onSeedChapter)
  onSeedRef.current = onSeedChapter

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const projectChanged = lastProjectPathRef.current !== projectPath
    activeProjectPathRef.current = projectPath
    loadSeqRef.current += 1
    const reqSeq = loadSeqRef.current

    if (projectChanged) {
      lastProjectPathRef.current = projectPath
      projectEpochRef.current += 1
      setBundle(EMPTY_BUNDLE)
      setLoadErrorMsg(null)
      onResetRef.current()
    }
    if (!projectPath) {
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setLoadErrorMsg(null)
    const loader = bundleLoader ?? loadDefaultImpactBundle
    void loader(projectPath)
      .then((loaded) => {
        if (cancelled || !mountedRef.current || loadSeqRef.current !== reqSeq || activeProjectPathRef.current !== projectPath) return
        setBundle(loaded)
        onSeedRef.current(loaded, projectChanged)
      })
      .catch((err: unknown) => {
        if (cancelled || !mountedRef.current || loadSeqRef.current !== reqSeq || activeProjectPathRef.current !== projectPath) return
        const msg = toErrorMessage(err)
        logger.warn("RevisionImpactView", "load impact bundle failed", { error: msg })
        setLoadErrorMsg(msg)
      })
      .finally(() => {
        if (!cancelled && mountedRef.current && loadSeqRef.current === reqSeq) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [bundleLoader, dataVersion, projectPath, reloadNonce])

  return { bundle, loading, loadErrorMsg, mountedRef, activeProjectPathRef, projectEpochRef }
}

function useRevisionImpactController(bundleLoader?: (projectPath: string) => Promise<RevisionImpactBundle>) {
  const project = useWikiStore((s) => s.project)
  const dataVersion = useWikiStore((s) => s.dataVersion)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setActiveView = useWikiStore((s) => s.setActiveView)

  const [missingChapterNum, setMissingChapterNum] = useState<number | null>(null)
  const [copyFailed, setCopyFailed] = useState(false)
  const [mode, setMode] = useState<ImpactSimulationMode>("setting_term")
  const [sourceChapterNumber, setSourceChapterNumber] = useState(1)
  const [editedDraftText, setEditedDraftText] = useState("")
  const [termsInput, setTermsInput] = useState("")
  const [activeTab, setActiveTab] = useState<RippleImpactTab>("chapters")
  const [maxReplanChapters, setMaxReplanChapters] = useState(5)
  const [reviewedChapters, setReviewedChapters] = useState<ReadonlySet<number>>(() => new Set())
  const [reloadNonce, setReloadNonce] = useState(0)

  const { bundle, loading, loadErrorMsg, mountedRef, activeProjectPathRef, projectEpochRef } =
    useImpactBundleLoader(
      project?.path ?? null,
      dataVersion,
      reloadNonce,
      bundleLoader,
      () => {
        setSourceChapterNumber(1)
        setEditedDraftText("")
        setTermsInput("")
        setReviewedChapters(new Set())
        setMissingChapterNum(null)
        setCopyFailed(false)
      },
      (loaded, projectChanged) => {
        if (loaded.chapters.length > 0) {
          const first = loaded.chapters[0]!
          setSourceChapterNumber((prev) =>
            !projectChanged && loaded.chapters.some((c) => c.chapterNumber === prev) ? prev : first.chapterNumber,
          )
          setEditedDraftText((prev) => (!projectChanged && prev ? prev : first.content))
        } else if (projectChanged) {
          setSourceChapterNumber(1)
          setEditedDraftText("")
        }
      },
    )

  const sourceDoc = useMemo(
    () => bundle.chapters.find((c) => c.chapterNumber === sourceChapterNumber),
    [bundle.chapters, sourceChapterNumber],
  )
  const suggestedEntities = useMemo(() => {
    const fromChapter = sourceDoc ? extractSuggestedChapterEntities(sourceDoc.content, bundle) : []
    if (fromChapter.length > 0) return fromChapter
    return [
      ...bundle.characters.slice(0, 6).map((c) => c.characterName),
      ...bundle.foreshadows.slice(0, 5).map((f) => f.name),
      ...bundle.subplots.slice(0, 5).map((s) => s.title),
    ].filter(Boolean)
  }, [bundle, sourceDoc])

  const customTerms = useMemo(() => parseCustomTerms(termsInput), [termsInput])
  const report = useMemo(
    () => runRevisionImpactSimulation(bundle, { mode, sourceChapterNumber, editedDraftText, customTerms, maxReplanChapters }),
    [bundle, customTerms, editedDraftText, maxReplanChapters, mode, sourceChapterNumber],
  )
  const reviewedCount = useMemo(
    () => report.rippleChapters.filter((ch) => reviewedChapters.has(ch.chapterNumber)).length,
    [report.rippleChapters, reviewedChapters],
  )

  const handleSelectChapter = useCallback(
    (num: number) => {
      setSourceChapterNumber(num)
      const doc = bundle.chapters.find((c) => c.chapterNumber === num)
      setEditedDraftText(doc?.content ?? "")
      setReviewedChapters(new Set())
      setMissingChapterNum(null)
    },
    [bundle.chapters],
  )
  const handleToggleSuggestedTerm = useCallback((term: string) => {
    setTermsInput((prev) => {
      const current = parseCustomTerms(prev)
      const exists = current.some((x) => x.toLowerCase() === term.toLowerCase())
      return (exists ? current.filter((x) => x.toLowerCase() !== term.toLowerCase()) : [...current, term]).join(", ")
    })
  }, [])
  const handleSimulateDeleteEntity = useCallback((term: string) => {
    setEditedDraftText((prev) => prev.split(term).join(""))
  }, [])
  const handleToggleReviewed = useCallback((chNum: number) => {
    setReviewedChapters((prev) => {
      const next = new Set(prev)
      if (next.has(chNum)) next.delete(chNum)
      else next.add(chNum)
      return next
    })
  }, [])
  const handleOpenChapter = useCallback(
    async (chNum: number) => {
      if (!project) return
      const reqPath = project.path
      const reqEpoch = projectEpochRef.current
      setMissingChapterNum(null)
      setCopyFailed(false)
      try {
        const direct = bundle.chapters.find((c) => c.chapterNumber === chNum)?.path
        const path = direct ?? (await findChapterFileByNumber(reqPath, chNum))
        if (!mountedRef.current || activeProjectPathRef.current !== reqPath || projectEpochRef.current !== reqEpoch) return
        if (path) {
          setSelectedFile(path)
          setActiveView("wiki")
        } else {
          setMissingChapterNum(chNum)
        }
      } catch (err: unknown) {
        logger.warn("RevisionImpactView", "open chapter failed", { chapterNumber: chNum, error: toErrorMessage(err) })
        if (mountedRef.current && activeProjectPathRef.current === reqPath) {
          setMissingChapterNum(chNum)
        }
      }
    },
    [activeProjectPathRef, bundle.chapters, mountedRef, project, projectEpochRef, setActiveView, setSelectedFile],
  )

  return {
    project, bundle, loading, loadErrorMsg, missingChapterNum, copyFailed, setCopyFailed,
    mode, setMode, sourceChapterNumber, editedDraftText, setEditedDraftText, termsInput, setTermsInput,
    activeTab, setActiveTab, maxReplanChapters, setMaxReplanChapters, reviewedChapters,
    reviewedCount, suggestedEntities, report, setActiveView,
    reload: () => setReloadNonce((n) => n + 1),
    handleSelectChapter, handleToggleSuggestedTerm, handleSimulateDeleteEntity,
    handleToggleReviewed, handleOpenChapter,
  }
}

function RippleTabContent({
  ctrl,
  copied,
  onCopyChecklist,
}: {
  readonly ctrl: ReturnType<typeof useRevisionImpactController>
  readonly copied: boolean
  readonly onCopyChecklist: () => void
}) {
  if (ctrl.activeTab === "chapters") {
    return (
      <RippleChaptersPanel
        chapters={ctrl.report.rippleChapters}
        reviewedChapters={ctrl.reviewedChapters}
        onToggleReviewed={ctrl.handleToggleReviewed}
        onOpenChapter={(ch) => void ctrl.handleOpenChapter(ch)}
      />
    )
  }
  if (ctrl.activeTab === "threads") {
    return (
      <RippleThreadsPanel
        report={ctrl.report}
        onOpenForeshadowing={() => ctrl.setActiveView("foreshadowingMap")}
        onOpenStorylines={() => ctrl.setActiveView("storylineStudio")}
      />
    )
  }
  if (ctrl.activeTab === "canon") {
    return (
      <RippleCanonPanel
        edges={ctrl.report.impact.affectedEdges}
        resources={ctrl.report.impactedResources}
        onOpenCanon={() => ctrl.setActiveView("canonEditor")}
        onOpenStateLedger={() => ctrl.setActiveView("stateLedger")}
      />
    )
  }
  return (
    <BoundedReplanDraftPanel
      report={ctrl.report}
      maxChapters={ctrl.maxReplanChapters}
      copied={copied}
      onMaxChaptersChange={ctrl.setMaxReplanChapters}
      onCopyChecklist={onCopyChecklist}
      onOpenSceneBeats={() => ctrl.setActiveView("sceneBeats")}
      onOpenFollowUp={() => ctrl.setActiveView("followUpCenter")}
      onOpenChapter={(ch) => void ctrl.handleOpenChapter(ch)}
    />
  )
}

function RippleTabBar({
  tabs,
  activeTab,
  onSelectTab,
}: {
  readonly tabs: ReadonlyArray<{ id: RippleImpactTab; labelKey: string; count: number }>
  readonly activeTab: RippleImpactTab
  readonly onSelectTab: (tab: RippleImpactTab) => void
}) {
  const { t } = useTranslation()
  const handleKeyDown = (e: React.KeyboardEvent, idx: number) => {
    if (e.key === "ArrowRight") {
      e.preventDefault()
      onSelectTab(tabs[(idx + 1) % tabs.length]!.id)
    } else if (e.key === "ArrowLeft") {
      e.preventDefault()
      onSelectTab(tabs[(idx - 1 + tabs.length) % tabs.length]!.id)
    } else if (e.key === "Home") {
      e.preventDefault()
      onSelectTab(tabs[0]!.id)
    } else if (e.key === "End") {
      e.preventDefault()
      onSelectTab(tabs[tabs.length - 1]!.id)
    }
  }
  return (
    <div role="tablist" aria-label={t("visualStudio.revisionImpact.tabsAria")} className="flex flex-wrap items-center gap-1.5">
      {tabs.map((tab, idx) => {
        const active = activeTab === tab.id
        return (
          <button
            key={tab.id}
            id={`revision-impact-tab-${tab.id}`}
            type="button"
            role="tab"
            tabIndex={active ? 0 : -1}
            aria-selected={active}
            aria-controls={`revision-impact-panel-${tab.id}`}
            data-testid={`revision-impact-tab-${tab.id}`}
            onClick={() => onSelectTab(tab.id)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              active
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-card text-muted-foreground hover:text-foreground"
            }`}
          >
            <span>{t(tab.labelKey)}</span>
            <span className="rounded-full bg-background/20 px-1.5 py-0.25 text-[10px] tabular-nums">
              {tab.count}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function useChecklistCopy(
  report: ReturnType<typeof runRevisionImpactSimulation>,
  sourceChapterNumber: number,
  onCopyFailed: (failed: boolean) => void,
) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tRef = useRef(t)
  tRef.current = t

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const handleCopyChecklist = useCallback(async () => {
    const tr = tRef.current
    const md = formatReplanChecklistMarkdown(report, sourceChapterNumber, {
      heading: tr("visualStudio.revisionImpact.title"),
      riskLabel: tr("visualStudio.revisionImpact.kpiRisk"),
      affectedEntitiesLabel: tr("visualStudio.revisionImpact.affectedEntitiesLabel"),
      actionReplan: tr("visualStudio.revisionImpact.actionReplanOutline"),
      actionRecheck: tr("visualStudio.revisionImpact.actionRecheckContinuity"),
      draftNotice: tr("visualStudio.revisionImpact.draftOnlyNotice"),
      chapterPrefix: tr("visualStudio.revisionImpact.chapterPrefix"),
    })
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
      onCopyFailed(true)
      return
    }
    try {
      await navigator.clipboard.writeText(md)
      onCopyFailed(false)
      setCopied(true)
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        setCopied(false)
        copyTimerRef.current = null
      }, 1800)
    } catch (err: unknown) {
      logger.warn("RevisionImpactView", "clipboard write failed", { error: toErrorMessage(err) })
      setCopied(false)
      onCopyFailed(true)
    }
  }, [onCopyFailed, report, sourceChapterNumber])

  return { copied, handleCopyChecklist }
}

export function RevisionImpactView({ bundleLoader }: RevisionImpactViewProps = {}) {
  const { t } = useTranslation()
  const ctrl = useRevisionImpactController(bundleLoader)
  const { copied, handleCopyChecklist } = useChecklistCopy(
    ctrl.report,
    ctrl.sourceChapterNumber,
    ctrl.setCopyFailed,
  )

  if (!ctrl.project) {
    return (
      <EditorialEmptyState
        testId="revision-impact-no-project"
        className="editorial-studio-canvas h-full"
        icon={<Activity className="h-5 w-5" />}
        title={t("visualStudio.revisionImpact.noProject")}
        description={t("visualStudio.revisionImpact.noProjectHint")}
      />
    )
  }

  const tabs: ReadonlyArray<{ id: RippleImpactTab; labelKey: string; count: number }> = [
    { id: "chapters", labelKey: "visualStudio.revisionImpact.tabChapters", count: ctrl.report.rippleChapters.length },
    {
      id: "threads",
      labelKey: "visualStudio.revisionImpact.tabThreads",
      count: ctrl.report.impactedForeshadows.length + ctrl.report.impactedSubplots.length,
    },
    {
      id: "canon",
      labelKey: "visualStudio.revisionImpact.tabCanon",
      count: ctrl.report.impact.affectedEdges.length + ctrl.report.impactedResources.length,
    },
    {
      id: "replan",
      labelKey: "visualStudio.revisionImpact.tabReplan",
      count: ctrl.report.replanDraft.boundedCount,
    },
  ]

  const statusText =
    ctrl.missingChapterNum !== null
      ? t("visualStudio.revisionImpact.chapterFileNotFound", { num: ctrl.missingChapterNum })
      : ctrl.copyFailed
        ? t("visualStudio.revisionImpact.copyFailed")
        : null

  return (
    <div
      data-testid="revision-impact-view"
      className="editorial-studio-canvas flex h-full min-h-0 flex-col overflow-hidden"
    >
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border/75 bg-card/90 px-4 py-3 sm:px-6">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <Activity className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <div className="min-w-0">
            <h1 className="truncate text-sm font-semibold tracking-tight text-foreground">
              {t("visualStudio.revisionImpact.title")}
            </h1>
            <p className="truncate text-xs text-muted-foreground">
              {t("visualStudio.revisionImpact.subtitle")}
            </p>
          </div>
        </div>
        <button
          type="button"
          data-testid="revision-impact-refresh"
          onClick={ctrl.reload}
          disabled={ctrl.loading}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${ctrl.loading ? "animate-spin" : ""}`} aria-hidden="true" />
          <span>{t("visualStudio.revisionImpact.refresh")}</span>
        </button>
      </header>

      <EditorialStudioBody>
        {ctrl.loadErrorMsg ? (
          <div
            role="alert"
            data-testid="revision-impact-load-error"
            className="rounded-xl border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
          >
            {t("visualStudio.revisionImpact.loadError", { error: ctrl.loadErrorMsg })}
          </div>
        ) : null}
        {statusText ? (
          <div
            role="status"
            data-testid="revision-impact-status-notice"
            className="rounded-xl border border-warning/45 bg-warning/15 px-3.5 py-2 text-xs text-warning-foreground"
          >
            {statusText}
          </div>
        ) : null}
        <div className="grid flex-1 grid-cols-1 items-start gap-4 @[1120px]/studio:grid-cols-[minmax(320px,380px)_minmax(0,1fr)] @[1520px]/studio:grid-cols-[minmax(360px,420px)_minmax(0,1fr)]">
          <div className="min-w-0 @[1120px]/studio:sticky @[1120px]/studio:top-0">
            <ImpactSimulatorControls
              mode={ctrl.mode}
              chapters={ctrl.bundle.chapters}
              sourceChapterNumber={ctrl.sourceChapterNumber}
              editedDraftText={ctrl.editedDraftText}
              termsInput={ctrl.termsInput}
              suggestedEntities={ctrl.suggestedEntities}
              onModeChange={ctrl.setMode}
              onSelectChapter={ctrl.handleSelectChapter}
              onEditedDraftChange={ctrl.setEditedDraftText}
              onTermsInputChange={ctrl.setTermsInput}
              onToggleSuggestedTerm={ctrl.handleToggleSuggestedTerm}
              onSimulateDeleteEntity={ctrl.handleSimulateDeleteEntity}
            />
          </div>

          <div className="flex min-h-full min-w-0 flex-col gap-4 self-stretch">
            <RevisionImpactKpiBar report={ctrl.report} reviewedCount={ctrl.reviewedCount} />

            <RippleTabBar tabs={tabs} activeTab={ctrl.activeTab} onSelectTab={ctrl.setActiveTab} />

            <div
              role="tabpanel"
              id={`revision-impact-panel-${ctrl.activeTab}`}
              aria-labelledby={`revision-impact-tab-${ctrl.activeTab}`}
              className="flex min-h-0 flex-1 flex-col"
            >
              <RippleTabContent
                ctrl={ctrl}
                copied={copied}
                onCopyChecklist={() => void handleCopyChecklist()}
              />
            </div>
          </div>
        </div>
      </EditorialStudioBody>
    </div>
  )
}
