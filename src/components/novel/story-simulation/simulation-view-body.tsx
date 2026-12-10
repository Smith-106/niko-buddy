import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type {
  AgentChatMessage,
  NovelAgent,
  RumorEvent,
  SimulationDebugTrace,
  SimulationReport,
  StoryBranch,
  StoryFramework,
  TimelineEvent,
} from "@/lib/novel/director";
import { useStorySimulationStore } from "@/stores/story-simulation-store";
import { PROGRESS_PHASES, SimulatingTimelinePanel } from "./simulation-debug-panels";
import { SimulationConfigPanel } from "./simulation-config-panel";
import { FrameworkConfirmPanel } from "./framework-confirm-panel";
import { DraftPhaseView, ReportPhaseCenter } from "./simulation-phase-views";
import { InterviewHistoryView } from "./interview-history-view";
import { BranchManagerPanel } from "./branch-manager-panel";
import { HistoryResultsModal } from "./history-results-modal";
import { BranchCompareView } from "./branch-compare-view";
import { AgentChatPanel } from "./agent-chat-panel";
import { ProgressPanel } from "./progress-panel";
import type { DraftViewTab, ReportViewTab, SimulationPhase } from "./simulation-run-helpers";

function getSimulationProgressTitle(phase: SimulationPhase, t: TFunction): string {
  switch (phase) {
    case "extracting":
      return t("storySimulation.extracting");
    case "framework-generating":
      return t("storySimulation.generatingFramework");
    case "simulating":
      return t("storySimulation.simulating");
    case "report-generating":
      return t("storySimulation.generatingReport");
    case "draft-generating":
      return t("storySimulation.generatingDraft");
    default:
      return "";
  }
}

function SimulationStatusBanners({
  error,
  infoMessage,
  onClearError,
  onClearInfo,
}: {
  error: string | null;
  infoMessage: string | null;
  onClearError: () => void;
  onClearInfo: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      {error && (
        <div className="flex items-center justify-between gap-3 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-sm text-destructive">
          <span>
            {t("storySimulation.error")}: {error}
          </span>
          <button type="button" className="shrink-0 text-xs underline" onClick={onClearError}>
            {t("storySimulation.back")}
          </button>
        </div>
      )}
      {infoMessage && !error && (
        <div className="flex items-center justify-between gap-3 border-b border-success/30 bg-success/10 px-4 py-2 text-sm text-success-foreground">
          <span>{infoMessage}</span>
          <button type="button" className="shrink-0 text-xs underline" onClick={onClearInfo}>
            {t("storySimulation.close")}
          </button>
        </div>
      )}
    </>
  );
}

function SimulatingPhaseStage({
  progress,
  label,
  timelineEvents,
  debugTraces,
  currentFramework,
  isCancelling,
  onInterviewAgent,
  onCancel,
}: {
  progress: number;
  label: string;
  timelineEvents: TimelineEvent[];
  debugTraces: SimulationDebugTrace[];
  currentFramework: StoryFramework | null;
  isCancelling: boolean;
  onInterviewAgent: (id: string, name: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const branches = useStorySimulationStore((s) => s.branches);
  const activeBranchId = useStorySimulationStore((s) => s.activeBranchId);
  const compareBranchIds = useStorySimulationStore((s) => s.compareBranchIds);
  const isCompareMode = useStorySimulationStore((s) => s.isCompareMode);
  const saveCurrentAsBranch = useStorySimulationStore((s) => s.saveCurrentAsBranch);
  const deleteBranch = useStorySimulationStore((s) => s.deleteBranch);
  const renameBranch = useStorySimulationStore((s) => s.renameBranch);
  const switchToBranch = useStorySimulationStore((s) => s.switchToBranch);
  const setCompareMode = useStorySimulationStore((s) => s.setCompareMode);
  const toggleCompareBranch = useStorySimulationStore((s) => s.toggleCompareBranch);
  const clearCompareSelection = useStorySimulationStore((s) => s.clearCompareSelection);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        className="max-h-40 shrink-0 space-y-1.5 overflow-y-auto border-b px-3 py-2"
        data-testid="sim-live-bubbles"
      >
        <div className="text-xs font-medium text-muted-foreground">{t("storySimulation.liveLines")}</div>
        {timelineEvents.slice(-8).map((ev) => (
          <div
            key={ev.id}
            data-testid={`sim-live-bubble-${ev.id}`}
            className="w-fit max-w-full rounded-2xl rounded-tl-sm bg-muted px-3 py-1.5 text-sm"
          >
            <span className="mr-2 text-xs font-medium text-primary">{ev.actorName}</span>
            {ev.content}
          </div>
        ))}
        {timelineEvents.length === 0 && (
          <div className="text-xs text-muted-foreground">{t("storySimulation.waitingEvents")}</div>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {isCompareMode ? (
          <BranchCompareView
            branches={branches}
            compareBranchIds={compareBranchIds}
            onBack={() => setCompareMode(false)}
          />
        ) : (
          <SimulatingTimelinePanel
            progress={progress}
            label={label}
            events={timelineEvents}
            debugTraces={debugTraces}
            framework={currentFramework}
            onInterviewAgent={onInterviewAgent}
            onCancel={onCancel}
            cancelling={isCancelling}
            branches={branches}
            activeBranchId={activeBranchId}
            compareBranchIds={compareBranchIds}
            isCompareMode={isCompareMode}
            onSaveBranch={saveCurrentAsBranch}
            onDeleteBranch={deleteBranch}
            onRenameBranch={renameBranch}
            onSwitchBranch={switchToBranch}
            onToggleCompareBranch={toggleCompareBranch}
            onSetCompareMode={setCompareMode}
            onClearCompareSelection={clearCompareSelection}
          />
        )}
      </div>
    </div>
  );
}

function ReportViewingPhaseStage(props: {
  reportViewTab: ReportViewTab;
  onReportTabChange: (tab: ReportViewTab) => void;
  currentReport: SimulationReport | null;
  timelineEvents: TimelineEvent[];
  debugTraces: SimulationDebugTrace[];
  currentRumors: RumorEvent[];
  currentAgents: Map<string, NovelAgent>;
  hasDraft: boolean;
  onResimulate: () => void;
  onGenerateDraft: (branch: StoryBranch) => void;
  onInterviewAgent: (id: string, name: string) => void;
  onViewDraft: () => void;
  onViewInterviewHistory: () => void;
  onExtractConflictsToDraft: () => void;
  activeChatAgent: { id: string; name: string } | null;
  agentChatMessages: AgentChatMessage[];
  chatInput: string;
  onChatInputChange: (val: string) => void;
  onSendChat: () => void;
  onCloseChat: () => void;
  onExportChat: () => void;
  onSaveChat: () => void;
  chatSending: boolean;
  chatExporting: boolean;
  chatSaving: boolean;
  chatLogRef: RefObject<HTMLDivElement | null>;
}) {
  const branches = useStorySimulationStore((s) => s.branches);
  const activeBranchId = useStorySimulationStore((s) => s.activeBranchId);
  const compareBranchIds = useStorySimulationStore((s) => s.compareBranchIds);
  const isCompareMode = useStorySimulationStore((s) => s.isCompareMode);
  const saveCurrentAsBranch = useStorySimulationStore((s) => s.saveCurrentAsBranch);
  const deleteBranch = useStorySimulationStore((s) => s.deleteBranch);
  const renameBranch = useStorySimulationStore((s) => s.renameBranch);
  const switchToBranch = useStorySimulationStore((s) => s.switchToBranch);
  const setCompareMode = useStorySimulationStore((s) => s.setCompareMode);
  const toggleCompareBranch = useStorySimulationStore((s) => s.toggleCompareBranch);
  const clearCompareSelection = useStorySimulationStore((s) => s.clearCompareSelection);

  return (
    <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
      {isCompareMode ? (
        <div className="min-w-0 min-h-0 flex-1 overflow-hidden">
          <BranchCompareView
            branches={branches}
            compareBranchIds={compareBranchIds}
            onBack={() => setCompareMode(false)}
          />
        </div>
      ) : (
        <ReportPhaseCenter
          tab={props.reportViewTab}
          onTabChange={props.onReportTabChange}
          currentReport={props.currentReport}
          timelineEvents={props.timelineEvents}
          debugTraces={props.debugTraces}
          currentRumors={props.currentRumors}
          currentAgents={props.currentAgents}
          hasDraft={props.hasDraft}
          onResimulate={props.onResimulate}
          onGenerateDraft={props.onGenerateDraft}
          onInterviewAgent={props.onInterviewAgent}
          onViewDraft={props.onViewDraft}
          onViewInterviewHistory={props.onViewInterviewHistory}
          onExtractConflictsToDraft={props.onExtractConflictsToDraft}
        />
      )}
      {props.activeChatAgent ? (
        <AgentChatPanel
          agentName={props.activeChatAgent.name}
          messages={props.agentChatMessages}
          input={props.chatInput}
          onInputChange={props.onChatInputChange}
          onSend={props.onSendChat}
          onClose={props.onCloseChat}
          onExport={props.onExportChat}
          onSave={props.onSaveChat}
          sending={props.chatSending}
          exporting={props.chatExporting}
          saving={props.chatSaving}
          chatLogRef={props.chatLogRef}
        />
      ) : (
        <div className="flex max-h-[45%] w-full shrink-0 flex-col border-t p-3 lg:max-h-none lg:w-80 lg:border-t-0 lg:border-l">
          <div className="min-h-0 flex-1 overflow-hidden">
            <BranchManagerPanel
              branches={branches}
              activeBranchId={activeBranchId}
              compareBranchIds={compareBranchIds}
              isCompareMode={isCompareMode}
              onSaveBranch={saveCurrentAsBranch}
              onDeleteBranch={deleteBranch}
              onRenameBranch={renameBranch}
              onSwitchBranch={switchToBranch}
              onToggleCompareBranch={toggleCompareBranch}
              onSetCompareMode={setCompareMode}
              onClearCompareSelection={clearCompareSelection}
            />
          </div>
        </div>
      )}
    </div>
  );
}

export interface SimulationViewBodyProps {
  projectPath: string | undefined;
  currentFramework: StoryFramework | null;
  currentReport: SimulationReport | null;
  timelineEvents: TimelineEvent[];
  debugTraces: SimulationDebugTrace[];
  currentRumors: RumorEvent[];
  isCancelling: boolean;
  showHistoryModal: boolean;
  reportViewTab: ReportViewTab;
  draftViewTab: DraftViewTab;
  activeChatAgent: { id: string; name: string } | null;
  agentChatMessages: AgentChatMessage[];
  chatInput: string;
  chatSending: boolean;
  chatExporting: boolean;
  chatSaving: boolean;
  chatLogRef: RefObject<HTMLDivElement | null>;
  onSetShowHistoryModal: (open: boolean) => void;
  onSetReportViewTab: (tab: ReportViewTab) => void;
  onSetDraftViewTab: (tab: DraftViewTab) => void;
  onChatInputChange: (val: string) => void;
  onCancel: () => void;
  onStart: () => void;
  onConfirmFramework: () => void;
  onRegenerateFramework: () => void;
  onSaveFramework: () => void;
  onSelectHistoryResult: (resultId: string) => void;
  onContinuePartialResult: (resultId: string) => void;
  onResimulate: () => void;
  onGenerateDraft: (branch: StoryBranch) => void;
  onInterviewAgent: (id: string, name: string) => void;
  onBackToReport: () => void;
  onViewDraft: () => void;
  onExtractConflictsToDraft: () => void;
  onSendChat: () => void;
  onCloseChat: () => void;
  onExportChat: () => void;
  onSaveChat: () => void;
}

export function SimulationViewBody(props: SimulationViewBodyProps) {
  const { t } = useTranslation();
  const phase = useStorySimulationStore((s) => s.phase);
  const progress = useStorySimulationStore((s) => s.progress);
  const progressLabel = useStorySimulationStore((s) => s.progressLabel);
  const error = useStorySimulationStore((s) => s.error);
  const infoMessage = useStorySimulationStore((s) => s.infoMessage);
  const currentDraft = useStorySimulationStore((s) => s.currentDraft);
  const currentAgents = useStorySimulationStore((s) => s.currentAgents);
  const setError = useStorySimulationStore((s) => s.setError);
  const setInfoMessage = useStorySimulationStore((s) => s.setInfoMessage);
  const setShowInterviewHistory = useStorySimulationStore((s) => s.setShowInterviewHistory);

  const isProgressPhase = (PROGRESS_PHASES as readonly string[]).includes(phase);
  const progressTitle = getSimulationProgressTitle(phase, t);

  return (
    <div className="flex h-full">
      <h1 className="sr-only">{t("novel.nav.storySimulation", { defaultValue: "剧情推演" })}</h1>
      <div className="flex min-w-0 min-h-0 flex-1 flex-col overflow-hidden">
        <SimulationStatusBanners
          error={error}
          infoMessage={infoMessage}
          onClearError={() => setError(null)}
          onClearInfo={() => setInfoMessage(null)}
        />

        {isProgressPhase && phase !== "simulating" ? (
          <ProgressPanel
            progress={progress}
            label={progressLabel || progressTitle}
            onCancel={props.onCancel}
            cancelling={props.isCancelling}
          />
        ) : phase === "simulating" ? (
          <SimulatingPhaseStage
            progress={progress}
            label={progressLabel || progressTitle}
            timelineEvents={props.timelineEvents}
            debugTraces={props.debugTraces}
            currentFramework={props.currentFramework}
            isCancelling={props.isCancelling}
            onInterviewAgent={props.onInterviewAgent}
            onCancel={props.onCancel}
          />
        ) : phase === "framework-confirming" ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <FrameworkConfirmPanel
              onConfirm={props.onConfirmFramework}
              onRegenerate={props.onRegenerateFramework}
              onSave={props.onSaveFramework}
              onViewHistory={() => props.onSetShowHistoryModal(true)}
            />
            <HistoryResultsModal
              open={props.showHistoryModal}
              projectPath={props.projectPath}
              frameworkId={props.currentFramework?.id}
              onSelectResult={props.onSelectHistoryResult}
              onContinueResult={props.onContinuePartialResult}
              onClose={() => props.onSetShowHistoryModal(false)}
            />
          </div>
        ) : phase === "report-viewing" ? (
          <ReportViewingPhaseStage
            reportViewTab={props.reportViewTab}
            onReportTabChange={props.onSetReportViewTab}
            currentReport={props.currentReport}
            timelineEvents={props.timelineEvents}
            debugTraces={props.debugTraces}
            currentRumors={props.currentRumors}
            currentAgents={currentAgents}
            hasDraft={!!currentDraft}
            onResimulate={props.onResimulate}
            onGenerateDraft={props.onGenerateDraft}
            onInterviewAgent={props.onInterviewAgent}
            onViewDraft={props.onViewDraft}
            onViewInterviewHistory={() => setShowInterviewHistory(true)}
            onExtractConflictsToDraft={props.onExtractConflictsToDraft}
            activeChatAgent={props.activeChatAgent}
            agentChatMessages={props.agentChatMessages}
            chatInput={props.chatInput}
            onChatInputChange={props.onChatInputChange}
            onSendChat={props.onSendChat}
            onCloseChat={props.onCloseChat}
            onExportChat={props.onExportChat}
            onSaveChat={props.onSaveChat}
            chatSending={props.chatSending}
            chatExporting={props.chatExporting}
            chatSaving={props.chatSaving}
            chatLogRef={props.chatLogRef}
          />
        ) : phase === "draft-viewing" ? (
          <DraftPhaseView
            tab={props.draftViewTab}
            onTabChange={props.onSetDraftViewTab}
            timelineEvents={props.timelineEvents}
            debugTraces={props.debugTraces}
            currentRumors={props.currentRumors}
            currentAgents={currentAgents}
            hasDraft={!!currentDraft}
            onBack={props.onBackToReport}
            onResimulate={props.onResimulate}
            onGenerateDraft={props.onGenerateDraft}
            onInterviewAgent={props.onInterviewAgent}
            onViewDraft={props.onViewDraft}
            onViewInterviewHistory={() => setShowInterviewHistory(true)}
          />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <SimulationConfigPanel onStart={props.onStart} />
          </div>
        )}
      </div>
      <InterviewHistoryView />
    </div>
  );
}
