import { useCallback, useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { DirectorPanel, type DirectorPanelProgress } from "@/components/novel/director-panel"
import { EvidenceDashboardSection } from "@/components/novel/evidence-dashboard-section"
import { SubgateAlertsSection } from "@/components/novel/subgate-alerts-section"
import { deriveAndSaveWorldBlueprint } from "@/lib/novel/canon"
import { advanceDirectorAutomatically, collectProjectSnapshot, retryDirector, hasPersistedDirectorState, loadDirectorPersisted, saveDirectorPersisted, saveDirectorIdeaInput, createDirectorPipeline, loadStageArtifacts } from "@/lib/novel/director"
import { buildStageJournalRuntime } from "@/lib/novel/pipeline"
import type { DirectorSnapshot, DirectorIdeaInput, DirectorPersistedFile, DirectorStageArtifacts } from "@/lib/novel/director"
import { useWikiStore } from "@/stores/wiki-store"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import { buildDirectorAcpPrefillPrompt } from "./antigravity-acp-handoff-helpers"
import { assessLlmHealth } from "@/lib/llm-health"
import { writeFileAtomic, createDirectory, fileExists, listDirectory } from "@/commands/fs"
import { logger, toErrorMessage } from "@/lib/utils"
import { toast } from "@/lib/toast"
import { useDebouncedPersist } from "@/hooks/use-debounced-persist"
import { Play, Rocket, PenLine, Settings as SettingsIcon } from "lucide-react"
import { recordOnboardingMilestone } from "@/lib/onboarding-funnel"
import { missingIdeaFields } from "./director-view-helpers"

export interface DirectorViewProps {
  projectId: string
}

type RunLogEntry = { t: number; level: "info" | "success" | "error"; text: string }
type RunLogLevel = "all" | RunLogEntry["level"]
type AppendLogFn = (level: RunLogEntry["level"], text: string) => void

const AUTO_MARK_ITEMS = [
  ["worldComplete", "directorPanel.markWorld"],
  ["protagonistNamed", "directorPanel.markProtagonist"],
  ["antagonistNamed", "directorPanel.markAntagonist"],
  ["frameworkChosen", "directorPanel.markFramework"],
  ["volumesPlanned", "directorPanel.markVolumes"],
] as const

const RUNLOG_LEVELS = ["all", "info", "success", "error"] as const

const RUNLOG_LEVEL_KEYS: Record<RunLogLevel, string> = {
  all: "directorPanel.runlogLevelAll",
  info: "directorPanel.runlogLevelInfo",
  success: "directorPanel.runlogLevelSuccess",
  error: "directorPanel.runlogLevelError",
}

function buildPrefilledIdeaInput(
  base: DirectorIdeaInput,
  projectName?: string,
  projectGenre?: string,
): DirectorIdeaInput {
  const title = base.title.trim() ? base.title : (projectName?.trim() ?? "")
  const genre = base.genre.trim() ? base.genre : (projectGenre?.trim() ?? "")
  return { ...base, title, genre }
}

async function createNextLocalChapter(
  projectPath: string,
  formatDefaultTitle: (num: number) => string,
): Promise<string> {
  // 章节规范路径为 wiki/chapters/chapter-NNN.md，与知识树/扫描器/正文编辑器同源
  const chaptersDir = `${projectPath}/wiki/chapters`
  await createDirectory(chaptersDir)
  // 若已有章节则追加下一章号，不覆盖已有正文
  let num = 1
  let chapterPath = `${chaptersDir}/chapter-001.md`
  while ((await fileExists(chapterPath)) && num < 999) {
    num += 1
    chapterPath = `${chaptersDir}/chapter-${String(num).padStart(3, "0")}.md`
  }
  const title = formatDefaultTitle(num)
  const escapedTitle = title.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
  // 规范章节 frontmatter（type / chapter_number / title / chapter_status）——Draft-first 本地正文，不走 LLM
  const content = [
    "---",
    "type: chapter",
    `chapter_number: ${num}`,
    `title: "${escapedTitle}"`,
    "chapter_status: draft",
    "---",
    "",
    `# ${title}`,
    "",
    "",
  ].join("\n")
  await writeFileAtomic(chapterPath, content)
  recordOnboardingMilestone("firstChapterCreatedAt")
  return chapterPath
}

function useDirectorPersistence(params: {
  projectId: string
  projectSwitchKey: string
  projectName?: string
  projectGenre?: string
  activeTokenRef: React.MutableRefObject<number>
  onIdeaUpdated: () => void
}) {
  const { projectId, projectSwitchKey, projectName, projectGenre, activeTokenRef, onIdeaUpdated } = params
  const [persisted, setPersisted] = useState<DirectorPersistedFile | null>(null)
  const [started, setStarted] = useState(false)
  const [snapshot, setSnapshot] = useState<DirectorSnapshot | null>(null)
  const [artifacts, setArtifacts] = useState<DirectorStageArtifacts>({})

  const projectNameRef = useRef(projectName)
  projectNameRef.current = projectName
  const projectGenreRef = useRef(projectGenre)
  projectGenreRef.current = projectGenre

  const persistedRef = useRef(persisted)
  persistedRef.current = persisted
  const ideaSaveQueueRef = useRef<Promise<void>>(Promise.resolve())
  const debouncedSaveIdea = useDebouncedPersist<{ pid: string; idea: DirectorIdeaInput }>(
    ({ pid, idea }) => {
      ideaSaveQueueRef.current = ideaSaveQueueRef.current
        .then(() => saveDirectorIdeaInput(pid, idea))
        .catch((err) => {
          logger.warn("director-view", "saveDirectorIdeaInput failed", { projectId: pid, error: toErrorMessage(err) })
        })
    },
    150,
  )

  const cancelDebouncedSaveIdea = debouncedSaveIdea.cancel
  const prevSwitchKeyRef = useRef(projectSwitchKey)
  useEffect(() => {
    const switchedProject = prevSwitchKeyRef.current !== projectSwitchKey
    prevSwitchKeyRef.current = projectSwitchKey
    if (switchedProject) {
      cancelDebouncedSaveIdea()
    }
    let cancelled = false
    const token = activeTokenRef.current
    setPersisted(null)
    setStarted(false)
    setSnapshot(null)
    setArtifacts({})
    void (async () => {
      const has = await hasPersistedDirectorState(projectId)
      if (cancelled || activeTokenRef.current !== token) return
      if (has) {
        const file = await loadDirectorPersisted(projectId)
        if (cancelled || activeTokenRef.current !== token) return
        setPersisted({
          ...file,
          ideaInput: buildPrefilledIdeaInput(file.ideaInput, projectNameRef.current, projectGenreRef.current),
        })
      }
      setStarted(has)
    })()
    return () => {
      cancelled = true
    }
  }, [projectId, projectSwitchKey, activeTokenRef, cancelDebouncedSaveIdea])

  const refreshSnapshot = useCallback(async () => {
    const current = persistedRef.current
    if (!current) return
    const token = activeTokenRef.current
    const snap = await collectProjectSnapshot(projectId, current.ideaInput)
    if (activeTokenRef.current !== token) return
    setSnapshot(snap)
  }, [projectId, activeTokenRef])

  const refreshArtifacts = useCallback(async () => {
    const token = activeTokenRef.current
    const stages = await loadStageArtifacts(projectId).catch((err) => {
      logger.warn("director-view", "loadStageArtifacts fallback empty", { projectId, error: toErrorMessage(err) })
      return {} as DirectorStageArtifacts
    })
    if (activeTokenRef.current !== token) return stages
    setArtifacts(stages)
    return stages
  }, [projectId, activeTokenRef])

  const pipelineState = persisted?.state ?? null
  useEffect(() => {
    if (!pipelineState) return
    void refreshSnapshot()
    void refreshArtifacts()
  }, [pipelineState, refreshSnapshot, refreshArtifacts])

  const updateIdea = (patch: Partial<DirectorIdeaInput>) => {
    const current = persistedRef.current
    if (!current) return
    const next = { ...current.ideaInput, ...patch }
    const nextFile = { ...current, ideaInput: next }
    persistedRef.current = nextFile
    setPersisted(nextFile)
    debouncedSaveIdea.schedule({ pid: projectId, idea: next })
    onIdeaUpdated()
  }

  return { persisted, setPersisted, started, setStarted, snapshot, artifacts, refreshSnapshot, refreshArtifacts, updateIdea }
}

interface UseDirectorAdvanceArgs {
  projectId: string
  activeTokenRef: React.MutableRefObject<number>
  advanceCtlRef: React.MutableRefObject<AbortController | null>
  llmConfig: ReturnType<typeof useWikiStore.getState>["llmConfig"]
  persisted: DirectorPersistedFile | null
  artifacts: DirectorStageArtifacts
  setPersisted: (file: DirectorPersistedFile) => void
  setBusy: (busy: boolean) => void
  setGap: (gap: string | null) => void
  setProgress: (progress: DirectorPanelProgress) => void
  refreshArtifacts: () => Promise<DirectorStageArtifacts>
  refreshSnapshot: () => Promise<void>
  appendLog: AppendLogFn
}

function applyAdvanceOutcomeUI(params: {
  outcome: Awaited<ReturnType<typeof advanceDirectorAutomatically>>
  stages: DirectorStageArtifacts
  setProgress: (progress: DirectorPanelProgress) => void
  appendLog: AppendLogFn
  setGap: (gap: string | null) => void
  t: ReturnType<typeof useTranslation>["t"]
}) {
  const { outcome, stages, setProgress, appendLog, setGap, t } = params
  setProgress({
    status: outcome.advanced ? "advanced" : outcome.error ? "failed" : "gating",
    artifacts: stages,
    error: outcome.error ?? null,
    ...(outcome.drafts ? { drafts: outcome.drafts } : {}),
  })
  if (outcome.advanced) {
    appendLog("success", t("directorPanel.logAdvanceSuccess"))
    return
  }
  const reason = outcome.error ?? outcome.blockedReason ?? outcome.gap ?? null
  const unknownReason = t("directorPanel.logUnknownReason")
  appendLog(
    outcome.error ? "error" : "info",
    outcome.error
      ? t("directorPanel.logAdvanceFailed", { reason: reason ?? unknownReason })
      : t("directorPanel.logGateBlocked", { reason: reason ?? unknownReason }),
  )
  setGap(reason)
}

function applyAdvanceFailureUI(params: {
  error: unknown
  aborted: boolean
  artifacts: DirectorStageArtifacts
  appendLog: AppendLogFn
  setGap: (gap: string | null) => void
  setProgress: (progress: DirectorPanelProgress) => void
  t: ReturnType<typeof useTranslation>["t"]
}) {
  const { error, aborted, artifacts, appendLog, setGap, setProgress, t } = params
  if (aborted) {
    appendLog("info", t("directorPanel.logTerminated"))
    setGap(t("directorPanel.terminated"))
    setProgress({ status: "idle", artifacts, error: null })
    return
  }
  const msg = error instanceof Error ? error.message : String(error)
  appendLog("error", t("directorPanel.logAdvanceError", { error: msg }))
  setGap(msg)
  setProgress({ status: "failed", artifacts, error: msg })
}

function useDirectorAdvance({
  projectId, activeTokenRef, advanceCtlRef, llmConfig, persisted, artifacts, setPersisted, setBusy, setGap, setProgress, refreshArtifacts, refreshSnapshot, appendLog,
}: UseDirectorAdvanceArgs) {
  const { t } = useTranslation()
  // 终止推演：在途推进的 AbortController（仅 advance 接 signal，长 LLM 可真中断）。
  const [advanceCtl, setAdvanceCtl] = useState<AbortController | null>(null)

  const handleAdvance = useCallback(async () => {
    const active = persisted
    if (!active) return
    if (active.state.currentPhase === "idea") {
      const missing = missingIdeaFields(active.ideaInput, t)
      if (missing.length > 0) {
        const sep = t("directorPanel.fieldSeparator", { defaultValue: "、" })
        const msg = t("directorPanel.ideaMissing", { fields: missing.join(sep) })
        appendLog("info", msg)
        setGap(msg)
        return
      }
    }
    const token = activeTokenRef.current
    const ctl = new AbortController()
    advanceCtlRef.current = ctl
    setAdvanceCtl(ctl)
    setBusy(true)
    setGap(null)
    setProgress({ status: "generating", artifacts, error: null })
    appendLog("info", t("directorPanel.logAdvanceStart"))
    try {
      const journal = buildStageJournalRuntime(projectId, true)
      const outcome = await advanceDirectorAutomatically(projectId, active.state, active.ideaInput, {
        llmConfig, journal, signal: ctl.signal,
      })
      if (activeTokenRef.current !== token) return
      if (ctl.signal.aborted) {
        applyAdvanceFailureUI({ error: null, aborted: true, artifacts, appendLog, setGap, setProgress, t })
        return
      }
      const file = { ...active, state: outcome.state }
      await saveDirectorPersisted(projectId, file)
      if (activeTokenRef.current !== token) return
      setPersisted(file)
      const stages = await refreshArtifacts()
      if (activeTokenRef.current !== token) return
      await refreshSnapshot()
      if (activeTokenRef.current !== token) return
      applyAdvanceOutcomeUI({ outcome, stages, setProgress, appendLog, setGap, t })
    } catch (e) {
      if (activeTokenRef.current !== token) return
      applyAdvanceFailureUI({ error: e, aborted: ctl.signal.aborted, artifacts, appendLog, setGap, setProgress, t })
    } finally {
      if (advanceCtlRef.current === ctl) advanceCtlRef.current = null
      if (activeTokenRef.current === token) {
        setAdvanceCtl(null)
        setBusy(false)
      }
    }
  }, [activeTokenRef, advanceCtlRef, artifacts, llmConfig, persisted, projectId, refreshArtifacts, refreshSnapshot, appendLog, setBusy, setGap, setPersisted, setProgress, t])

  const handleTerminate = useCallback(() => {
    advanceCtl?.abort()
  }, [advanceCtl])

  const clearAdvanceCtl = useCallback(() => {
    setAdvanceCtl(null)
  }, [])

  return { advanceCtl, handleAdvance, handleTerminate, clearAdvanceCtl }
}

interface DirectorLlmBlockedActionsProps {
  busy: boolean
  testIdSuffix: string
  iconClassName: string
  containerClassName: string
  onLocalWrite: () => void
  onUseAntigravityAcp: () => void
  onConfigureLlm: () => void
}

function DirectorLlmBlockedActions({
  busy, testIdSuffix, iconClassName, containerClassName, onLocalWrite, onUseAntigravityAcp, onConfigureLlm,
}: DirectorLlmBlockedActionsProps) {
  const { t } = useTranslation()
  return (
    <div className={containerClassName}>
      <Button size="sm" variant="default" data-testid={`director-local-write${testIdSuffix}`} disabled={busy} onClick={onLocalWrite}>
        <PenLine className={iconClassName} />
        {t("directorPanel.localWrite")}
      </Button>
      <Button size="sm" variant="outline" data-testid={`director-use-antigravity-acp${testIdSuffix}`} onClick={onUseAntigravityAcp}>
        {t("directorPanel.useAntigravityAcp")}
      </Button>
      <Button size="sm" variant="outline" data-testid={`director-configure-llm${testIdSuffix}`} onClick={onConfigureLlm}>
        <SettingsIcon className={iconClassName} />
        {t("directorPanel.configureLlm")}
      </Button>
    </div>
  )
}

interface DirectorHeroViewProps {
  busy: boolean
  llmBlocked: boolean
  llmHealthLabel: string
  onStart: () => void
  onLocalWrite: () => void
  onUseAntigravityAcp: () => void
  onConfigureLlm: () => void
}

function DirectorHeroView({
  busy, llmBlocked, llmHealthLabel, onStart, onLocalWrite, onUseAntigravityAcp, onConfigureLlm,
}: DirectorHeroViewProps) {
  const { t } = useTranslation()
  return (
    <div className="flex min-h-full w-full flex-col items-center justify-center p-6 sm:p-8">
      <div className="editorial-paper-sheet flex w-full max-w-2xl flex-col items-center gap-5 p-6 text-center sm:p-8">
        <div className="flex h-11 w-11 items-center justify-center rounded-full bg-secondary/85 text-primary">
          <Rocket className="h-5 w-5" aria-hidden="true" />
        </div>
        <div className="space-y-1.5">
          <h1 className="text-base font-semibold tracking-tight text-foreground sm:text-lg">
            {t("directorPanel.heroTitle")}
          </h1>
          <p className="max-w-lg text-sm leading-relaxed text-muted-foreground">
            {t("directorPanel.heroDesc")}
          </p>
        </div>
        {/* J05-04/F-010：LLM 不可用时，开书管线 CTA 禁用 + 本地写作分流 */}
        {llmBlocked ? (
          <div className="flex w-full max-w-lg flex-col items-center gap-3 border-t border-border/65 pt-5" data-testid="director-llm-blocked">
            <div className="w-full space-y-1 rounded-xl bg-warning/10 px-5 py-4">
              <p className="text-sm font-medium text-warning-foreground">{llmHealthLabel}</p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("directorPanel.llmBlockedHint")}
              </p>
            </div>
            <DirectorLlmBlockedActions
              busy={busy}
              testIdSuffix=""
              iconClassName="mr-1 h-4 w-4"
              containerClassName="flex flex-wrap justify-center gap-2 pt-1"
              onLocalWrite={onLocalWrite}
              onUseAntigravityAcp={onUseAntigravityAcp}
              onConfigureLlm={onConfigureLlm}
            />
          </div>
        ) : (
          <div className="flex w-full justify-center border-t border-border/65 pt-5">
            <Button onClick={onStart} disabled={busy} data-testid="director-start">
              <Play className="mr-1 h-4 w-4" />
              {t("directorPanel.start")}
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

function DirectorIdeaCard({
  ideaInput,
  onUpdateIdea,
}: {
  ideaInput: DirectorIdeaInput
  onUpdateIdea: (patch: Partial<DirectorIdeaInput>) => void
}) {
  const { t } = useTranslation()
  const ideaComplete =
    ideaInput.title.trim() !== "" && ideaInput.genre.trim() !== "" && ideaInput.coreConflict.trim() !== ""
  return (
    <div className="editorial-paper-sheet flex flex-col gap-2 p-4">
      <h3 className="text-sm font-semibold">{t("directorPanel.ideaTitle")}</h3>
      <label htmlFor="director-idea-title" className="text-xs text-muted-foreground">{t("directorPanel.ideaTitleField")}</label>
      <Input
        id="director-idea-title"
        value={ideaInput.title}
        onChange={(e) => onUpdateIdea({ title: e.target.value })}
        data-testid="director-idea-title"
        placeholder={t("directorPanel.ideaTitlePlaceholder")}
      />
      <label htmlFor="director-idea-genre" className="text-xs text-muted-foreground">{t("directorPanel.ideaGenreField")}</label>
      <Input
        id="director-idea-genre"
        value={ideaInput.genre}
        onChange={(e) => onUpdateIdea({ genre: e.target.value })}
        data-testid="director-idea-genre"
        placeholder={t("directorPanel.ideaGenrePlaceholder")}
      />
      <label htmlFor="director-idea-conflict" className="text-xs text-muted-foreground">{t("directorPanel.ideaConflictField")}</label>
      <Textarea
        id="director-idea-conflict"
        value={ideaInput.coreConflict}
        onChange={(e) => onUpdateIdea({ coreConflict: e.target.value })}
        data-testid="director-idea-conflict"
        placeholder={t("directorPanel.ideaConflictPlaceholder")}
        rows={3}
      />
      {!ideaComplete ? (
        <p className="text-xs text-warning-foreground" data-testid="director-idea-hint">
          {t("directorPanel.ideaHint")}
        </p>
      ) : null}
    </div>
  )
}

function DirectorMarksCard({
  snapshot,
  busy,
  onGenerateBlueprint,
}: {
  snapshot: DirectorSnapshot | null
  busy: boolean
  onGenerateBlueprint: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="editorial-paper-sheet flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="text-sm font-semibold">{t("directorPanel.marksTitle")}</h3>
          <p className="text-xs text-muted-foreground">{t("directorPanel.autoCollectHint")}</p>
        </div>
        <Button size="sm" variant="outline" className="w-fit shrink-0" data-testid="director-generate-blueprint" disabled={busy} onClick={onGenerateBlueprint}>
          {t("directorPanel.generateBlueprint")}
        </Button>
      </div>
      <div className="flex flex-wrap gap-2">
        {AUTO_MARK_ITEMS.map(([key, labelKey]) => {
          const ok = snapshot ? Boolean(snapshot[key]) : false
          return (
            <div
              key={key}
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${
                ok
                  ? "border-success/35 bg-success/10 text-foreground"
                  : "border-border/80 bg-background/60 text-muted-foreground"
              }`}
              data-testid={`director-auto-${key}`}
            >
              <span className={ok ? "text-success-foreground" : "text-muted-foreground"}>{ok ? "✓" : "○"}</span>
              <span>{t(labelKey)}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function DirectorRunLogSection({ runLog }: { runLog: RunLogEntry[] }) {
  const { t } = useTranslation()
  const [logOpen, setLogOpen] = useState(false)
  const [logLevel, setLogLevel] = useState<RunLogLevel>("all")
  // PAT-U5（ISS-20260712-006 batch-2）：折叠触发点补 aria-controls + region。
  const runlogPanelId = useId()
  const filteredLog = runLog.filter((e) => logLevel === "all" || e.level === logLevel)
  const title = t("directorPanel.runlogTitle")

  return (
    <div className="editorial-paper-sheet flex flex-col gap-2 p-4" data-testid="director-runlog">
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid="director-runlog-toggle"
          aria-expanded={logOpen}
          aria-controls={runlogPanelId}
          onClick={() => setLogOpen((v) => !v)}
          className="inline-flex min-h-6 items-center gap-1 text-sm font-semibold"
        >
          {logOpen ? "▾" : "▸"} {title}
        </button>
        {logOpen && (
          <div
            className="ml-auto flex items-center gap-1"
            role="group"
            aria-label={t("directorPanel.runlogFilterAria")}
          >
            {RUNLOG_LEVELS.map((lv) => (
              <button
                key={lv}
                type="button"
                data-testid={`director-runlog-filter-${lv}`}
                aria-pressed={logLevel === lv}
                onClick={() => setLogLevel(lv)}
                className={logLevel === lv ? "rounded border border-primary px-2 py-0.5 text-xs font-medium" : "rounded border px-2 py-0.5 text-xs text-muted-foreground"}
              >
                {t(RUNLOG_LEVEL_KEYS[lv])}
              </button>
            ))}
          </div>
        )}
      </div>
      {logOpen && (
        <div id={runlogPanelId} role="region" aria-label={title}>
          {filteredLog.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="director-runlog-empty">
              {t("directorPanel.runlogEmpty")}
            </p>
          ) : (
            <ol className="flex flex-col gap-1">
              {filteredLog.map((entry, idx) => (
                <li key={`${entry.t}-${idx}`} data-testid="director-runlog-item" data-level={entry.level} className="flex items-center gap-2 text-xs">
                  <span className="shrink-0 tabular-nums text-muted-foreground">[{new Date(entry.t).toLocaleTimeString()}]</span>
                  <span className={entry.level === "error" ? "text-destructive" : entry.level === "success" ? "text-success-foreground" : "text-foreground"}>
                    {entry.text}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </div>
  )
}

function DirectorLlmBlockedBanner({
  llmHealthLabel,
  busy,
  onLocalWrite,
  onUseAntigravityAcp,
  onConfigureLlm,
}: {
  llmHealthLabel: string
  busy: boolean
  onLocalWrite: () => void
  onUseAntigravityAcp: () => void
  onConfigureLlm: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning/40 bg-warning/10 p-3" data-testid="director-llm-blocked-banner">
      <div className="flex items-center gap-2 text-sm">
        <span className="text-warning-foreground">●</span>
        <span className="font-medium">{llmHealthLabel}</span>
        <span className="text-xs text-muted-foreground">
          {t("directorPanel.llmBlockedBanner")}
        </span>
      </div>
      <DirectorLlmBlockedActions
        busy={busy}
        testIdSuffix="-banner"
        iconClassName="mr-1 h-3.5 w-3.5"
        containerClassName="flex flex-wrap gap-2"
        onLocalWrite={onLocalWrite}
        onUseAntigravityAcp={onUseAntigravityAcp}
        onConfigureLlm={onConfigureLlm}
      />
    </div>
  )
}

function DirectorNextStepBar({ onGotoWriting, onGotoMainControl }: { onGotoWriting: () => void; onGotoMainControl: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="editorial-paper-sheet flex flex-wrap items-center justify-between gap-2 p-3.5">
      <span className="text-xs text-muted-foreground">{t("directorPanel.nextStep")}</span>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="default" data-testid="director-goto-writing" onClick={onGotoWriting}>
          {t("directorPanel.gotoWriting")}
        </Button>
        <Button size="sm" variant="outline" data-testid="director-goto-main-control" onClick={onGotoMainControl}>
          {t("directorPanel.gotoMainControl")}
        </Button>
      </div>
    </div>
  )
}

/**
 * 60 号设计：开书导演主视图（C-glm 共识）— 显式启动门（D3）+ ideaInput 落盘（D4）。
 * MIG-001：阶段门输入改为从项目真实产物自动采集（world-blueprint store /
 * entities characters / wiki-outlines / snapshots），不再依赖手动 checkbox。
 */
function useDirectorLocalWrite(params: {
  project: ReturnType<typeof useWikiStore.getState>["project"]
  projectId: string
  activeTokenRef: React.MutableRefObject<number>
  setBusy: (busy: boolean) => void
  setGap: (gap: string | null) => void
  setFileTree: ReturnType<typeof useWikiStore.getState>["setFileTree"]
  bumpDataVersion: () => void
  setSelectedFile: (path: string | null) => void
  setActiveView: ReturnType<typeof useWikiStore.getState>["setActiveView"]
  t: ReturnType<typeof useTranslation>["t"]
}) {
  const { project, projectId, activeTokenRef, setBusy, setGap, setFileTree, bumpDataVersion, setSelectedFile, setActiveView, t } = params
  return useCallback(async () => {
    if (!project) return
    const token = activeTokenRef.current
    setBusy(true)
    try {
      const pp = project.path.replace(/\\/g, "/").replace(/\/+$/, "")
      const chapterPath = await createNextLocalChapter(pp, (num) =>
        t("directorPanel.defaultChapterTitle", { num }),
      )
      if (activeTokenRef.current !== token) return
      try {
        const tree = await listDirectory(pp)
        if (activeTokenRef.current !== token) return
        setFileTree(tree)
      } catch (err) {
        logger.warn("DirectorView", "refresh file tree after local chapter write failed (non-fatal)", { path: pp, error: toErrorMessage(err) })
      }
      if (activeTokenRef.current !== token) return
      bumpDataVersion()
      setSelectedFile(chapterPath)
      setActiveView("wiki")
    } catch (err) {
      if (activeTokenRef.current !== token) return
      const msg = toErrorMessage(err)
      logger.warn("DirectorView", "handleLocalWrite failed", { projectId, error: msg })
      setGap(msg)
      toast.error(msg)
    } finally {
      if (activeTokenRef.current === token) setBusy(false)
    }
  }, [activeTokenRef, project, projectId, setBusy, setGap, setFileTree, bumpDataVersion, setSelectedFile, setActiveView, t])
}

function useDirectorQuickActions({
  project,
  projectId,
  projectGenre,
  activeTokenRef,
  persisted,
  artifacts,
  setBusy,
  setGap,
  setPersisted,
  setStarted,
  setProgress,
  refreshSnapshot,
  appendLog,
  setFileTree,
  bumpDataVersion,
  setSelectedFile,
  setActiveView,
  t,
}: {
  project: ReturnType<typeof useWikiStore.getState>["project"]
  projectId: string
  projectGenre?: string
  activeTokenRef: React.MutableRefObject<number>
  persisted: DirectorPersistedFile | null
  artifacts: DirectorStageArtifacts
  setBusy: (busy: boolean) => void
  setGap: (gap: string | null) => void
  setPersisted: (file: DirectorPersistedFile) => void
  setStarted: (started: boolean) => void
  setProgress: (progress: DirectorPanelProgress) => void
  refreshSnapshot: () => Promise<void>
  appendLog: AppendLogFn
  setFileTree: ReturnType<typeof useWikiStore.getState>["setFileTree"]
  bumpDataVersion: () => void
  setSelectedFile: (path: string | null) => void
  setActiveView: ReturnType<typeof useWikiStore.getState>["setActiveView"]
  t: ReturnType<typeof useTranslation>["t"]
}) {
  const handleStart = useCallback(async () => {
    const token = activeTokenRef.current
    setBusy(true)
    try {
      const initialIdea = buildPrefilledIdeaInput(
        { title: "", genre: "", coreConflict: "" },
        project?.name,
        projectGenre,
      )
      const file: DirectorPersistedFile = { fileVersion: 1, state: createDirectorPipeline(), ideaInput: initialIdea }
      await saveDirectorPersisted(projectId, file)
      if (activeTokenRef.current !== token) return
      setPersisted(file)
      setStarted(true)
      setGap(null)
    } catch (err) {
      if (activeTokenRef.current !== token) return
      const msg = toErrorMessage(err)
      logger.warn("DirectorView", "handleStart failed", { projectId, error: msg })
      setGap(msg)
      toast.error(msg)
    } finally {
      if (activeTokenRef.current === token) setBusy(false)
    }
  }, [activeTokenRef, project?.name, projectGenre, projectId, setBusy, setGap, setPersisted, setStarted])

  const handleRetry = useCallback(async () => {
    const active = persisted
    if (!active) return
    const token = activeTokenRef.current
    setBusy(true)
    setGap(null)
    appendLog("info", t("directorPanel.logRetry"))
    try {
      const file = { ...active, state: retryDirector(active.state) }
      await saveDirectorPersisted(projectId, file)
      if (activeTokenRef.current !== token) return
      setPersisted(file)
      setProgress({ status: "idle", artifacts, error: null })
    } catch (err) {
      if (activeTokenRef.current !== token) return
      const msg = toErrorMessage(err)
      logger.warn("DirectorView", "handleRetry failed", { projectId, error: msg })
      appendLog("error", msg)
      setGap(msg)
      toast.error(msg)
    } finally {
      if (activeTokenRef.current === token) setBusy(false)
    }
  }, [activeTokenRef, artifacts, persisted, projectId, appendLog, setBusy, setGap, setPersisted, setProgress, t])

  const handleGenerateBlueprint = useCallback(async () => {
    const token = activeTokenRef.current
    setBusy(true)
    setGap(null)
    try {
      const bp = await deriveAndSaveWorldBlueprint(projectId)
      if (activeTokenRef.current !== token) return
      await refreshSnapshot()
      if (activeTokenRef.current !== token) return
      const total = Object.values(bp.layers).reduce((n, arr) => n + (arr?.length ?? 0), 0)
      if (total === 0) {
        appendLog("info", t("directorPanel.logBlueprintEmpty"))
        setGap(t("directorPanel.blueprintEmpty"))
      } else {
        appendLog("success", t("directorPanel.logBlueprintDone"))
        setGap(t("directorPanel.blueprintDone"))
      }
    } catch (err) {
      if (activeTokenRef.current !== token) return
      const msg = toErrorMessage(err)
      logger.warn("DirectorView", "handleGenerateBlueprint failed", { projectId, error: msg })
      appendLog("error", msg)
      setGap(msg)
      toast.error(msg)
    } finally {
      if (activeTokenRef.current === token) setBusy(false)
    }
  }, [activeTokenRef, projectId, refreshSnapshot, setBusy, setGap, t, appendLog])

  const handleLocalWrite = useDirectorLocalWrite({
    project, projectId, activeTokenRef, setBusy, setGap, setFileTree, bumpDataVersion, setSelectedFile, setActiveView, t,
  })

  return { handleStart, handleRetry, handleGenerateBlueprint, handleLocalWrite }
}

function prefillDirectorAcpArchitectSlot(params: {
  projectName?: string
  ideaInput?: DirectorIdeaInput
  currentPhase?: string
  lang: string
  setActiveView: ReturnType<typeof useWikiStore.getState>["setActiveView"]
}): void {
  const prompt = buildDirectorAcpPrefillPrompt({
    projectName: params.projectName,
    title: params.ideaInput?.title,
    genre: params.ideaInput?.genre,
    coreConflict: params.ideaInput?.coreConflict,
    currentPhase: params.currentPhase ?? "idea",
    lang: params.lang,
  })
  const acpStore = useAntigravityAcpStore.getState()
  acpStore.requestSlotHandoff("architect")
  acpStore.setComposerText(prompt)
  params.setActiveView("antigravityAcp")
}

export function DirectorView({ projectId }: DirectorViewProps) {
  const { t, i18n } = useTranslation()
  const setActiveView = useWikiStore((s) => s.setActiveView)
  const setSelectedFile = useWikiStore((s) => s.setSelectedFile)
  const setFileTree = useWikiStore((s) => s.setFileTree)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  // J05-02/F-010：Director 接入六态模型健康，LLM 不可用时 CTA 禁用+本地写作分流
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const project = useWikiStore((s) => s.project)
  const projectGenre = useWikiStore((s) => s.novelConfig?.genre)
  const llmHealth = assessLlmHealth(llmConfig)
  const llmBlocked = !llmHealth.canWrite
  const [gap, setGap] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<DirectorPanelProgress>({ status: "idle", artifacts: null })
  const [runLog, setRunLog] = useState<RunLogEntry[]>([])
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const diagnosticsPanelId = useId()
  const activeTokenRef = useRef(0)
  const advanceCtlRef = useRef<AbortController | null>(null)
  const projectSwitchKey = `${projectId}::${project?.path ?? ""}`
  const prevSwitchKeyRef = useRef(projectSwitchKey)

  const appendLog = useCallback<AppendLogFn>((level, text) => {
    setRunLog((prev) => [...prev.slice(-29), { t: Date.now(), level, text }])
  }, [])
  const clearGap = useCallback(() => setGap(null), [])
  const { persisted, setPersisted, started, setStarted, snapshot, artifacts, refreshSnapshot, refreshArtifacts, updateIdea } =
    useDirectorPersistence({
      projectId,
      projectSwitchKey,
      projectName: project?.name,
      projectGenre,
      activeTokenRef,
      onIdeaUpdated: clearGap,
    })
  const ideaInput = persisted?.ideaInput ?? { title: "", genre: "", coreConflict: "" }
  const { advanceCtl, handleAdvance, handleTerminate, clearAdvanceCtl } = useDirectorAdvance({
    projectId, activeTokenRef, advanceCtlRef, llmConfig, persisted, artifacts,
    setPersisted, setBusy, setGap, setProgress, refreshArtifacts, refreshSnapshot, appendLog,
  })

  useEffect(() => {
    if (prevSwitchKeyRef.current !== projectSwitchKey) {
      prevSwitchKeyRef.current = projectSwitchKey
      setBusy(false)
      setGap(null)
      setProgress({ status: "idle", artifacts: null })
      setRunLog([])
      setDiagnosticsOpen(false)
      clearAdvanceCtl()
    }
    return () => {
      activeTokenRef.current += 1
      advanceCtlRef.current?.abort()
      advanceCtlRef.current = null
    }
  }, [projectSwitchKey, clearAdvanceCtl])

  const { handleStart, handleRetry, handleGenerateBlueprint, handleLocalWrite } = useDirectorQuickActions({
    project, projectId, projectGenre, activeTokenRef, persisted, artifacts,
    setBusy, setGap, setPersisted, setStarted, setProgress, refreshSnapshot,
    appendLog, setFileTree, bumpDataVersion, setSelectedFile, setActiveView, t,
  })

  const handleUseAntigravityAcp = useCallback(() => prefillDirectorAcpArchitectSlot({ projectName: project?.name, ideaInput: persisted?.ideaInput, currentPhase: persisted?.state.currentPhase, lang: i18n?.language ?? "zh", setActiveView }), [i18n?.language, persisted?.ideaInput, persisted?.state.currentPhase, project?.name, setActiveView])

  const localizedLlmHealthLabel = t(llmHealth.labelKey, { defaultValue: llmHealth.label })

  if (!started || !persisted) {
    return (
      <DirectorHeroView
        busy={busy}
        llmBlocked={llmBlocked}
        llmHealthLabel={localizedLlmHealthLabel}
        onStart={() => void handleStart()}
        onLocalWrite={() => void handleLocalWrite()}
        onUseAntigravityAcp={handleUseAntigravityAcp}
        onConfigureLlm={() => setActiveView("settings")}
      />
    )
  }

  return (
    <div className="@container subtle-scroll flex h-full flex-col overflow-y-auto p-6">
      <div className="mx-auto flex w-full max-w-[1520px] flex-col gap-4">
      <h1 className="sr-only">{t("directorPanel.title")}</h1>
      {llmBlocked && (
        <DirectorLlmBlockedBanner
          llmHealthLabel={localizedLlmHealthLabel}
          busy={busy}
          onLocalWrite={() => void handleLocalWrite()}
          onUseAntigravityAcp={handleUseAntigravityAcp}
          onConfigureLlm={() => setActiveView("settings")}
        />
      )}
      <div className="grid grid-cols-1 gap-4 @[860px]:grid-cols-2">
        <DirectorIdeaCard ideaInput={ideaInput} onUpdateIdea={updateIdea} />
        <DirectorPanel
          state={persisted.state}
          gap={gap}
          busy={busy}
          progress={{ ...progress, artifacts: progress.artifacts ?? artifacts }}
          onAdvance={() => void handleAdvance()}
          onRetry={() => void handleRetry()}
          onTerminate={advanceCtl ? handleTerminate : undefined}
        />
      </div>
      <DirectorMarksCard snapshot={snapshot} busy={busy} onGenerateBlueprint={() => void handleGenerateBlueprint()} />
      <div className="editorial-paper-sheet flex flex-col gap-3 p-4">
        <button
          type="button"
          data-testid="director-diagnostics-toggle"
          aria-expanded={diagnosticsOpen}
          aria-controls={diagnosticsPanelId}
          onClick={() => setDiagnosticsOpen((prev) => !prev)}
          className="inline-flex min-h-6 w-fit items-center gap-1.5 text-sm font-semibold text-foreground"
        >
          <span>{diagnosticsOpen ? "▾" : "▸"}</span>
          <span>{t("directorPanel.diagnosticsDrawerToggle")}</span>
          {runLog.length > 0 && (
            <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-normal tabular-nums text-muted-foreground">
              {runLog.length}
            </span>
          )}
        </button>
        {diagnosticsOpen && (
          <div
            id={diagnosticsPanelId}
            role="region"
            aria-label={t("directorPanel.diagnosticsDrawerToggle")}
            data-testid="director-diagnostics-drawer"
            className="grid grid-cols-1 gap-4 @[860px]:grid-cols-2"
          >
            <EvidenceDashboardSection projectId={projectId} />
            <SubgateAlertsSection projectId={projectId} />
            <div className="@[860px]:col-span-2">
              <DirectorRunLogSection runLog={runLog} />
            </div>
          </div>
        )}
      </div>
      <DirectorNextStepBar
        onGotoWriting={() => setActiveView("wiki")}
        onGotoMainControl={() => setActiveView("antigravityAcp")}
      />
      </div>
    </div>
  )
}
