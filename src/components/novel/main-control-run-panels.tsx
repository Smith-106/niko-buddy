import type { Dispatch, SetStateAction } from "react"
import type { TFunction } from "i18next"
import { WikiReader } from "@/components/editor/wiki-reader"
import type { AgentActivityEvent } from "@/lib/agent/types"
import type { MainControlResult, MainControlTraceSnapshot, TraceEntry } from "@/lib/novel/control-plane"
import type { WikiState } from "@/stores/wiki-store"
import { ChapterDirectory } from "./chapter-directory"
import { ForeshadowingPanel } from "./foreshadowing-panel"
import { LiveExecutionView } from "./live-execution-view"
import { MainControlDraftAdoptBlock } from "./main-control-draft-adopt-block"
import { MainControlGateRerunBlock } from "./main-control-gate-rerun-block"
import { STEP_STATUS_BADGE, StepIcon } from "./main-control-steps-block"
import { WorkHeatmapPanel } from "./work-heatmap-panel"
import type { MainControlTab } from "./main-control-handoff"
import { ACTIVITY_KIND_LABEL_KEYS, type DisplayActivity } from "./main-control-view-helpers"

export interface MainControlRunPanelsProps {
  activitiesEmptyKey: "mainControl.activitiesEmptySnapshot" | "mainControl.activitiesCorruptEmpty" | "mainControl.activitiesEmpty"
  displayActivities: DisplayActivity[]
  expanded: string[]
  finalRoundsUsed: number
  finalText: string
  handleDraftAdopted: (formalChapterPath: string) => void
  novelConfig: WikiState["novelConfig"]
  projectPath: string
  replaySnapshot: MainControlTraceSnapshot | null
  replayVerdictKey: "mainControl.replayOk" | "mainControl.replayFailed" | "mainControl.replayOkUnknown" | null
  replayVerdictTone: "text-success" | "text-warning-foreground" | "text-muted-foreground"
  result: MainControlResult | null
  selectedFile: string | null
  setActiveSettingsCategory: WikiState["setActiveSettingsCategory"]
  setActiveView: WikiState["setActiveView"]
  setExpanded: Dispatch<SetStateAction<string[]>>
  setExtraActivities: Dispatch<SetStateAction<AgentActivityEvent[]>>
  setSnapshotIngestOpen: Dispatch<SetStateAction<boolean>>
  setTab: Dispatch<SetStateAction<MainControlTab>>
  t: TFunction
  tab: MainControlTab
  trace: TraceEntry[]
  traceEmptyKey: "mainControl.traceEmptySnapshot" | "mainControl.traceCorruptEmpty" | "mainControl.traceEmpty"
}

function MainControlActivitiesCard({
  activitiesEmptyKey,
  displayActivities,
  replaySnapshot,
  stageJournalEnabled,
  t,
}: {
  activitiesEmptyKey: MainControlRunPanelsProps["activitiesEmptyKey"]
  displayActivities: DisplayActivity[]
  replaySnapshot: MainControlTraceSnapshot | null
  stageJournalEnabled: boolean | undefined
  t: TFunction
}) {
  return (
    <div className="h-full min-w-0 rounded-lg border p-2" data-testid="main-control-activities">
      <h3 className="mb-1 flex flex-wrap items-center gap-2 text-xs font-semibold">
        {t("mainControl.activitiesTitle", { count: displayActivities.length })}
        {replaySnapshot ? (
          <span className="text-xs font-normal text-muted-foreground" data-testid="main-control-activities-replay">
            {t("mainControl.traceReplay")}
          </span>
        ) : null}
      </h3>
      {stageJournalEnabled === false ? (
        <p className="text-xs text-muted-foreground" data-testid="main-control-stage-journal-off">
          {t("mainControl.stageJournalOff")}
        </p>
      ) : null}
      {displayActivities.length === 0 ? (
        // TASK-014 / RV-06：四种「空」必须说成四件事——快照不存在 / 快照损坏 /
        // 快照存在但那次没有阶段事件 / 本次运行没有阶段事件。
        <p className="text-xs text-muted-foreground" data-testid="main-control-activities-empty">
          {t(activitiesEmptyKey)}
        </p>
      ) : (
        <ul className="flex flex-col gap-0.5">
          {displayActivities.map((activity) => (
            <li key={activity.key} className="text-xs" data-testid={`main-control-activity-${activity.kind}`}>
              <span className="mr-1 font-medium">
                {ACTIVITY_KIND_LABEL_KEYS[activity.kind]
                  ? t(ACTIVITY_KIND_LABEL_KEYS[activity.kind] as string)
                  : activity.kind}
              </span>
              <span className="text-muted-foreground">{activity.title}</span>
              {activity.content ? (
                <span className="ml-1 text-muted-foreground">
                  {activity.content.length > 240 ? `${activity.content.slice(0, 240)}…` : activity.content}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function MainControlTraceCard({
  expanded,
  replaySnapshot,
  setExpanded,
  t,
  trace,
  traceEmptyKey,
}: {
  expanded: string[]
  replaySnapshot: MainControlTraceSnapshot | null
  setExpanded: Dispatch<SetStateAction<string[]>>
  t: TFunction
  trace: TraceEntry[]
  traceEmptyKey: MainControlRunPanelsProps["traceEmptyKey"]
}) {
  return (
    <div className="h-full min-w-0 rounded-lg border p-2" data-testid="main-control-trace">
      <h3 className="mb-1 flex items-center gap-2 text-xs font-semibold">
        {t("mainControl.traceTitle", { count: trace.length })}
        {replaySnapshot ? (
          <span className="text-xs font-normal text-muted-foreground" data-testid="main-control-trace-replay">
            {t("mainControl.traceReplay")}
          </span>
        ) : null}
      </h3>
      {trace.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="main-control-trace-empty">
          {t(traceEmptyKey)}
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {trace.map((entry) => {
            const open = expanded.includes(entry.callId)
            return (
              <li
                key={entry.callId}
                className="rounded-md border border-border/60 p-1.5"
                data-testid={`main-control-trace-entry-${entry.name}`}
              >
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() =>
                    setExpanded((prev) =>
                      prev.includes(entry.callId)
                        ? prev.filter((id) => id !== entry.callId)
                        : [...prev, entry.callId],
                    )
                  }
                  data-testid={`main-control-trace-toggle-${entry.name}`}
                  className="flex w-full flex-wrap items-center gap-1.5 text-left text-xs"
                >
                  <StepIcon status={entry.status} />
                  <span className="font-medium">{entry.title}</span>
                  <code className="text-xs text-muted-foreground">{entry.name}</code>
                  <span
                    data-testid={`main-control-trace-status-${entry.callId}`}
                    data-status={entry.status}
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${STEP_STATUS_BADGE[entry.status].className}`}
                  >
                    {t(STEP_STATUS_BADGE[entry.status].key)}
                  </span>
                  {entry.durationMs !== undefined ? (
                    <span className="text-xs text-muted-foreground">
                      {t("mainControl.traceDuration", { ms: entry.durationMs })}
                    </span>
                  ) : null}
                  <span className="ml-auto text-xs text-primary">
                    {open ? t("mainControl.traceHideRaw") : t("mainControl.traceShowRaw")}
                  </span>
                </button>
                <p className="mt-0.5 text-xs text-muted-foreground">{entry.summary}</p>
                <p className="text-xs text-muted-foreground" data-testid={`main-control-trace-input-${entry.name}`}>
                  {t("mainControl.traceInput", { input: entry.input })}
                </p>
                {entry.error ? (
                  <p className="text-xs text-destructive">
                    {t("mainControl.traceFailure", { reason: entry.error })}
                  </p>
                ) : null}
                {entry.details.length > 0 ? (
                  <ul className="mt-0.5 flex flex-col gap-0.5">
                    {entry.details.map((detail, index) => (
                      <li key={`${detail.label}-${index}`} className="text-xs text-muted-foreground">
                        {detail.label}：{detail.value}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {open ? (
                  <pre
                    className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-1 text-xs"
                    data-testid={`main-control-trace-raw-${entry.name}`}
                  >
                    {(entry.error ?? entry.result ?? t("mainControl.traceNoResult")).slice(0, 4000)}
                  </pre>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

export function MainControlRunPanels(props: MainControlRunPanelsProps) {
  const {
    activitiesEmptyKey,
    displayActivities,
    expanded,
    finalRoundsUsed,
    finalText,
    handleDraftAdopted,
    novelConfig,
    projectPath,
    replaySnapshot,
    replayVerdictKey,
    replayVerdictTone,
    result,
    selectedFile,
    setActiveSettingsCategory,
    setActiveView,
    setExpanded,
    setExtraActivities,
    setSnapshotIngestOpen,
    setTab,
    t,
    tab,
    trace,
    traceEmptyKey,
  } = props

  return (
    <>
      {tab === "run" && (
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
          <MainControlActivitiesCard
            activitiesEmptyKey={activitiesEmptyKey}
            displayActivities={displayActivities}
            replaySnapshot={replaySnapshot}
            stageJournalEnabled={novelConfig.stageJournalEnabled}
            t={t}
          />
          <MainControlTraceCard
            expanded={expanded}
            replaySnapshot={replaySnapshot}
            setExpanded={setExpanded}
            t={t}
            trace={trace}
            traceEmptyKey={traceEmptyKey}
          />
        </div>
      )}

      {tab === "drafts" && (
      <div className="rounded-lg border p-2" data-testid="main-control-drafts">
        <h3 className="mb-1 text-xs font-semibold">{t("mainControl.draftsTitle")}</h3>
        {!result || result.drafts.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("mainControl.draftHint")}</p>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {result.drafts.map((draft) => (
              <li key={draft.id} className="flex items-center gap-2 text-xs">
                <span className="text-primary">{draft.chapterName || draft.id}</span>
                {draft.words ? (
                  <span className="text-muted-foreground">
                    {t("mainControl.draftWords", { count: draft.words })}
                  </span>
                ) : null}
                <code className="truncate text-xs text-muted-foreground">{draft.id}</code>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-1 text-xs text-muted-foreground" data-testid="main-control-draft-hint">
          {t("mainControl.draftAcceptHint")}
        </p>
        {/* F1a：采纳不再只是提示——走 adoptMainControlDraft（accept seam = acceptChapterDraft），
            两步确认原样保留：先展开确认面板，第二步才写盘。 */}
        {projectPath ? (
          <MainControlDraftAdoptBlock
            projectPath={projectPath}
            selectedFile={selectedFile}
            onActivityEvent={(event) => setExtraActivities((prev) => [...prev, event])}
            onOpenGateRerun={() => setTab("live")}
            onOpenExtractSettings={() => {
              setActiveSettingsCategory?.("novel")
              setActiveView?.("settings")
            }}
            onOpenSnapshotIngest={() => setSnapshotIngestOpen(true)}
            onAdopted={handleDraftAdopted}
          />
        ) : null}
      </div>
      )}

      {tab === "context" && (
        <div className="grid gap-3 lg:grid-cols-2">
          <div className="rounded-lg border p-2" data-testid="main-control-chapter-directory">
            <ChapterDirectory />
          </div>
          <div className="rounded-lg border p-2" data-testid="main-control-foreshadowing">
            <ForeshadowingPanel />
          </div>
          <div className="rounded-lg border p-2 lg:col-span-2" data-testid="main-control-work-heatmap">
            {/* 动态工作热力图：实时看「跑到哪个阶段 / 卡在哪 / 每阶段烧了多少」，真源是 status.json 的 stage_metrics；不再多开一页。 */}
            <WorkHeatmapPanel />
          </div>
        </div>
      )}

      {tab === "live" && projectPath ? (
        <div className="flex flex-col gap-2">
          {/* F1b：门控重跑（判定唯一真源 buildDecisionGates；未评估落 skipped 不落 pass）。 */}
          <MainControlGateRerunBlock projectPath={projectPath} />
          <div className="rounded-lg border p-2" data-testid="main-control-live">
            <LiveExecutionView projectPath={projectPath} />
          </div>
        </div>
      ) : null}

      {tab === "run" && (result?.finalText || replaySnapshot) ? (
      <div className="rounded-lg border p-2" data-testid="main-control-final">
          <h3 className="mb-1 flex flex-wrap items-center gap-2 text-xs font-semibold">
            {t("mainControl.finalTitle")}
            {!result && replaySnapshot ? (
              <span className="text-xs font-normal text-muted-foreground" data-testid="main-control-final-replay">
                {t("mainControl.traceReplay")}
              </span>
            ) : null}
          </h3>
          {finalText ? (
            <WikiReader body={finalText} />
          ) : (
            <p className="text-xs text-muted-foreground" data-testid="main-control-final-empty">
              {t("mainControl.traceNoResult")}
            </p>
          )}
          <p className="mt-1 text-xs text-muted-foreground">
            {t("mainControl.roundsUsed", { count: finalRoundsUsed })}
          </p>
          {/* 回放：ok / stopReason 也在结论里可观测（不只看得到终稿）。 */}
          {replaySnapshot && replayVerdictKey ? (
            <p className="mt-0.5 flex flex-wrap items-center gap-2 text-xs" data-testid="main-control-replay-verdict">
              <span className={replayVerdictTone}>{t(replayVerdictKey)}</span>
              {replaySnapshot.stopReason ? (
                <span className="text-muted-foreground" data-testid="main-control-replay-stop-reason">
                  {t("mainControl.replayStopReason", { reason: replaySnapshot.stopReason })}
                </span>
              ) : null}
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  )
}
