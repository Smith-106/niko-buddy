import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import i18n from "@/i18n";

import { useWikiStore, type LlmConfig } from "@/stores/wiki-store";
import { useStorySimulationStore, type SavedSimulationResult } from "@/stores/story-simulation-store";
import {
  appendStageMetric,
  loadSimulationResults,
  runSimulation,
  saveSimulationResult,
  serializeSimulationState,
} from "@/lib/novel";
import type {
  ExtractionResult,
  NovelAgent,
  RumorEvent,
  SimulationCallbacks,
  SimulationDebugTrace,
  SimulationHistoryEntry,
  SimulationMode,
  SimulationReport,
  SimulationResumePoint,
  SimulationState,
  StagedEventPool,
  StoryDraft,
  StoryFramework,
  TimelineEvent,
} from "@/lib/novel/director";
import { formatOperationError } from "@/lib/format-operation-error";
import {
  createHistoryEntryFromTrace,
  mapSavedResultsList,
  persistAndRefreshSimulationResult,
  prepareConfirmSimulationInputs,
  runConfirmReportGeneration,
  tryRestoreSnapshotToMap,
  type DraftViewTab,
  type ReportViewTab,
  type ResumeSnapshotBundle,
  type SimulationPhase,
} from "./simulation-run-helpers";
import { useInterviewChat } from "./use-interview-chat";
import { useSimulationFlowActions, useSimulationTransientError } from "./use-simulation-actions";
import { SimulationViewBody } from "./simulation-view-body";

/** 一键提取：冲突类动作集合（对抗/推进/对话/反应），只取有正文的事件。 */
const CONFLICT_ACTION_TYPES: ReadonlySet<string> = new Set([
  "confront",
  "pushPlot",
  "speak",
  "react",
]);

/** 过滤出可一键提取的冲突动作事件（原文直取，不过 LLM）。 */
export function pickConflictEvents(events: TimelineEvent[]): TimelineEvent[] {
  return events.filter(
    (ev) => ev.content && ev.content.trim().length > 0 && CONFLICT_ACTION_TYPES.has(ev.actionType),
  );
}

/** 用冲突事件原文组装正文草稿（每事件一节，所见即所得）。 */
export function buildConflictDraft(events: TimelineEvent[], frameworkId: string): StoryDraft {
  const picked = pickConflictEvents(events).slice(0, 20);
  const chapters = picked.map((ev) => ({
    title: i18n.t("storySimulation.conflictDraftTitle", {
      actor: ev.actorName || i18n.t("storySimulation.narrator"),
      node: ev.nodeIndex + 1,
      round: ev.round,
    }),
    content: ev.content,
    correspondingNode: ev.nodeIndex,
    rawContent: ev.content,
  }));
  return {
    branchId: "extracted-conflicts",
    frameworkId,
    chapters,
    totalWords: chapters.reduce((n, c) => n + c.content.length, 0),
    createdAt: new Date().toISOString(),
  };
}

/** 条宽 helper 已切片至 ./simulation-phase-views；此处过渡 re-export 保外部引用路径/签名兼容。 */
export { branchProbabilityWidth, scoreBarWidth } from "./simulation-phase-views";

interface PartialSaveParams {
  partialReason: string;
  status?: "cancelled" | "partial";
  projectPath: string | undefined;
  currentFramework: StoryFramework | null;
  mode: SimulationMode;
  lastAgentsRef: RefObject<NovelAgent[]>;
  lastSimulationStateRef: RefObject<SimulationState | null>;
  t: TFunction;
  setSavedResults: (results: SavedSimulationResult[]) => void;
  setTransientInfoMessage: (msg: string, ms: number) => void;
}

interface ConfirmSimulationFlowParams {
  projectPath: string | undefined;
  currentFramework: StoryFramework | null;
  mode: SimulationMode;
  targetWords: number;
  sourceChapters: number;
  simulationRounds: number;
  userIdea: string;
  extractionResult: ExtractionResult | null;
  dynamicEventPool: string[] | StagedEventPool;
  baseLlmConfig: LlmConfig;
  lastAgentsRef: RefObject<NovelAgent[]>;
  lastSimulationStateRef: RefObject<SimulationState | null>;
  lastHistoryRoundRef: RefObject<number>;
  abortControllerRef: RefObject<AbortController | null>;
  operationGenerationRef: RefObject<number>;
  resumeSimulationRef: RefObject<SimulationResumePoint | null>;
  resumeSnapshotRef: RefObject<ResumeSnapshotBundle | null>;
  degradedRef: RefObject<boolean>;
  phaseBaseProgressRef: RefObject<number>;
  t: TFunction;
  clearTransientErrorTimer: () => void;
  showCancellationError: (message: string, generation: number, signal: AbortSignal) => void;
  setError: (err: string | null) => void;
  setTimelineEvents: (events: TimelineEvent[]) => void;
  setDebugTraces: (traces: SimulationDebugTrace[]) => void;
  setCurrentRumors: (rumors: RumorEvent[]) => void;
  setIsCancelling: (cancelling: boolean) => void;
  setPhase: (phase: SimulationPhase) => void;
  setProgress: (progress: number, label: string) => void;
  setExtractionResult: (extraction: ExtractionResult) => void;
  setCurrentReport: (report: SimulationReport | null) => void;
  setCurrentAgents: (agents: Map<string, NovelAgent>) => void;
  setSavedResults: (results: SavedSimulationResult[]) => void;
  setTransientInfoMessage: (msg: string, ms: number) => void;
  bumpListRefresh: () => void;
  clearHistory: () => void;
  addHistoryEntry: (entry: SimulationHistoryEntry) => void;
  addTimelineEvent: (event: TimelineEvent) => void;
  addDebugTrace: (trace: SimulationDebugTrace) => void;
}

async function savePartialSimulationResult(params: PartialSaveParams): Promise<void> {
  const { projectPath, currentFramework, partialReason } = params;
  /* v8 ignore next -- 台账 story-simulation-view.tsx L287：三处调用点（L661/695/765）都在 runSimulation 之后的中止分支，而进入推演必先过 L505 的同一个 projectPath/currentFramework 守卫 */
  if (!projectPath || !currentFramework) return;
  const state = useStorySimulationStore.getState();
  const savedTimelineEvents = state.timelineEvents;
  if (savedTimelineEvents.length === 0 && state.debugTraces.length === 0) return;

  const latestEvent = savedTimelineEvents[savedTimelineEvents.length - 1];
  const resume: SimulationResumePoint = {
    nextNodeIndex: latestEvent?.nodeIndex ?? 0,
    nextRound: latestEvent ? latestEvent.round + 1 : 0,
    timelineEvents: savedTimelineEvents,
  };
  const activeAgents =
    state.currentAgents.size > 0
      ? state.currentAgents
      : new Map(params.lastAgentsRef.current.map((agent) => [agent.characterId, agent]));
  const snapshotState: SimulationState = {
    currentRound: latestEvent?.round ?? 0,
    timelineEvents: savedTimelineEvents,
    activeAgents,
    worldState: params.lastSimulationStateRef.current?.worldState ?? {},
    directorEnabled: false,
    nextNodeInjectionMap: new Map(),
  };
  const agentsForSnapshot =
    activeAgents.size > 0 ? Array.from(activeAgents.values()) : params.lastAgentsRef.current;
  const agentSnapshot =
    agentsForSnapshot.length > 0
      ? serializeSimulationState(snapshotState, agentsForSnapshot)
      : undefined;

  await saveSimulationResult(
    projectPath,
    currentFramework.id,
    {
      frameworkId: currentFramework.id,
      mode: params.mode,
      characterAnalyses: [],
      branches: [],
      recommendation: params.t("storySimulation.partialRecommendation", { reason: partialReason }),
      createdAt: new Date().toISOString(),
    },
    undefined,
    savedTimelineEvents,
    agentSnapshot,
    state.currentRumors,
    state.debugTraces,
    {
      status: params.status ?? "partial",
      partialReason,
      resume,
    },
  );
  const results = await loadSimulationResults(projectPath, currentFramework.id);
  params.setSavedResults(mapSavedResultsList(currentFramework.id, results));
  params.setTransientInfoMessage(params.t("storySimulation.partialSavedInfo"), 5000);
}

function buildConfirmSimulationCallbacks(params: {
  projectPath: string;
  collectedTimeline: TimelineEvent[];
  degradedRef: RefObject<boolean>;
  lastAgentsRef: RefObject<NovelAgent[]>;
  lastSimulationStateRef: RefObject<SimulationState | null>;
  lastHistoryRoundRef: RefObject<number>;
  setProgress: (progress: number, label: string) => void;
  addTimelineEvent: (event: TimelineEvent) => void;
  addDebugTrace: (trace: SimulationDebugTrace) => void;
  setCurrentRumors: (rumors: RumorEvent[]) => void;
  setCurrentAgents: (agents: Map<string, NovelAgent>) => void;
  addHistoryEntry: (entry: SimulationHistoryEntry) => void;
}): SimulationCallbacks {
  const { projectPath } = params;
  return {
    onEvent: () => {},
    onProgress: (p, label) => params.setProgress(50 + Math.floor(p / 2), label),
    onComplete: () => {},
    onError: () => {},
    onDegraded: () => {
      params.degradedRef.current = true;
    },
    onTelemetry: (tele) => {
      void appendStageMetric(projectPath, {
        stage: "simulation_agent_run",
        latencyMs: tele.latencyMs,
        partial: tele.degraded || tele.aborted,
        timestamp: tele.timestamp,
      });
    },
    onTimelineEvent: (event) => {
      params.collectedTimeline.push(event);
      params.addTimelineEvent(event);
    },
    onDebugTrace: (trace) => {
      params.addDebugTrace(trace);
      params.setCurrentRumors(trace.rumors);
      params.setCurrentAgents(trace.activeAgents);
      params.lastAgentsRef.current = Array.from(trace.activeAgents.values());
      params.lastSimulationStateRef.current = {
        currentRound: trace.round,
        timelineEvents: useStorySimulationStore.getState().timelineEvents,
        activeAgents: trace.activeAgents,
        worldState: {},
        directorEnabled: false,
        nextNodeInjectionMap: new Map(),
      };
      if (trace.round !== params.lastHistoryRoundRef.current) {
        params.lastHistoryRoundRef.current = trace.round;
        params.addHistoryEntry(createHistoryEntryFromTrace(trace));
      }
    },
  };
}

function hasDynamicPoolEntries(pool: string[] | StagedEventPool): boolean {
  return Array.isArray(pool) ? pool.length > 0 : pool.all.length > 0;
}

function initConfirmAbortAndState(params: ConfirmSimulationFlowParams): AbortController {
  params.setError(null);
  params.setTimelineEvents([]);
  params.setDebugTraces(params.resumeSimulationRef.current ? params.resumeSnapshotRef.current?.debugTraces || [] : []);
  params.setCurrentRumors(params.resumeSimulationRef.current ? params.resumeSnapshotRef.current?.rumors || [] : []);
  params.setIsCancelling(false);
  params.degradedRef.current = false;
  const ac = new AbortController();
  params.abortControllerRef.current = ac;
  return ac;
}

async function runConfirmSimulationFlow(params: ConfirmSimulationFlowParams): Promise<void> {
  const { projectPath, currentFramework, t } = params;
  params.clearTransientErrorTimer();
  const operationGeneration = ++params.operationGenerationRef.current;
  if (!projectPath || !currentFramework) {
    params.setError(t("storySimulation.missingProjectOrFramework"));
    return;
  }
  const resumePoint = params.resumeSimulationRef.current;
  const resumeSnapshot = params.resumeSnapshotRef.current;
  const ac = initConfirmAbortAndState(params);
  const partialSaveParams: PartialSaveParams = {
    partialReason: t("storySimulation.cancelledPartialReason"),
    status: "cancelled",
    projectPath,
    currentFramework,
    mode: params.mode,
    lastAgentsRef: params.lastAgentsRef,
    lastSimulationStateRef: params.lastSimulationStateRef,
    t,
    setSavedResults: params.setSavedResults,
    setTransientInfoMessage: params.setTransientInfoMessage,
  };
  const abortToConfirming = async (msgKey: string) => {
    await savePartialSimulationResult(partialSaveParams);
    params.setPhase("framework-confirming");
    params.showCancellationError(t(msgKey), operationGeneration, ac.signal);
  };

  try {
    const { extraction, agents, llmConfig } = await prepareConfirmSimulationInputs({
      projectPath,
      currentFramework,
      frameworks: useStorySimulationStore.getState().frameworks,
      extractionResult: params.extractionResult,
      sourceChapters: params.sourceChapters,
      baseLlmConfig: params.baseLlmConfig,
      resumePoint,
      resumeSnapshot,
      phaseBaseProgressRef: params.phaseBaseProgressRef,
      t,
      setPhase: params.setPhase,
      setProgress: params.setProgress,
      setExtractionResult: params.setExtractionResult,
      bumpListRefresh: params.bumpListRefresh,
    });
    params.lastAgentsRef.current = agents;
    params.clearHistory();
    params.lastHistoryRoundRef.current = -1;
    const collectedTimeline: TimelineEvent[] = [];

    const events = await runSimulation(
      {
        agents,
        framework: currentFramework,
        mode: params.mode,
        wordBudget: params.targetWords,
        llmConfig,
        userIdea: params.userIdea || undefined,
        maxRoundsPerNode: params.simulationRounds > 0 ? params.simulationRounds : undefined,
        dynamicEventPool: hasDynamicPoolEntries(params.dynamicEventPool) ? params.dynamicEventPool : undefined,
        resume: resumePoint ?? undefined,
      },
      extraction,
      buildConfirmSimulationCallbacks({
        projectPath,
        collectedTimeline,
        degradedRef: params.degradedRef,
        lastAgentsRef: params.lastAgentsRef,
        lastSimulationStateRef: params.lastSimulationStateRef,
        lastHistoryRoundRef: params.lastHistoryRoundRef,
        setProgress: params.setProgress,
        addTimelineEvent: params.addTimelineEvent,
        addDebugTrace: params.addDebugTrace,
        setCurrentRumors: params.setCurrentRumors,
        setCurrentAgents: params.setCurrentAgents,
        addHistoryEntry: params.addHistoryEntry,
      }),
      ac.signal,
    );
    if (ac.signal.aborted) return await abortToConfirming("storySimulation.simulationCancelled");

    const { report, reportStart } = await runConfirmReportGeneration({
      collectedTimeline,
      agents,
      events,
      framework: currentFramework,
      mode: params.mode,
      llmConfig,
      signal: ac.signal,
      lastSimulationStateRef: params.lastSimulationStateRef,
      phaseBaseProgressRef: params.phaseBaseProgressRef,
      t,
      setPhase: params.setPhase,
      setProgress: params.setProgress,
    });
    if (ac.signal.aborted) return await abortToConfirming("storySimulation.cancelled");

    // 热力图遥测桥：推演报告生成即记一条 stage_metrics（non-fatal）
    void appendStageMetric(projectPath, {
      stage: "simulation_report",
      latencyMs: Date.now() - reportStart,
      timestamp: new Date().toISOString(),
    });
    params.setCurrentReport(report);
    params.setPhase("report-viewing");
    const latestStoreState = useStorySimulationStore.getState();
    await persistAndRefreshSimulationResult({
      projectPath,
      frameworkId: currentFramework.id,
      report,
      draft: undefined,
      timelineEvents: collectedTimeline,
      rumors: latestStoreState.currentRumors,
      debugTraces: latestStoreState.debugTraces,
      snapshotState: params.lastSimulationStateRef.current,
      agents: params.lastAgentsRef.current,
      extraOptions: params.degradedRef.current
        ? { status: "degraded", partialReason: t("storySimulation.degradedPartialReason") }
        : undefined,
      setSavedResults: params.setSavedResults,
      errorLogLabel: t("storySimulation.saveResultFailedLog"),
    });
    if (params.degradedRef.current) {
      params.setTransientInfoMessage(t("storySimulation.degradedInfo"), 8000);
    }
  } catch (err) {
    if (ac.signal.aborted) {
      await abortToConfirming("storySimulation.simulationCancelled");
    } else {
      params.setError(formatOperationError(t, err));
      params.setPhase("framework-confirming");
    }
  } finally {
    params.setIsCancelling(false);
    params.abortControllerRef.current = null;
    params.resumeSimulationRef.current = null;
    params.resumeSnapshotRef.current = null;
  }
}

interface StorySimulationRefs {
  lastAgentsRef: RefObject<NovelAgent[]>;
  lastSimulationStateRef: RefObject<SimulationState | null>;
  lastHistoryRoundRef: RefObject<number>;
  abortControllerRef: RefObject<AbortController | null>;
  resumeSimulationRef: RefObject<SimulationResumePoint | null>;
  degradedRef: RefObject<boolean>;
  resumeSnapshotRef: RefObject<ResumeSnapshotBundle | null>;
  phaseBaseProgressRef: RefObject<number>;
}

function useStorySimulationRefs(): StorySimulationRefs {
  const lastAgentsRef = useRef<NovelAgent[]>([]);
  const lastSimulationStateRef = useRef<SimulationState | null>(null);
  const lastHistoryRoundRef = useRef<number>(-1);
  const abortControllerRef = useRef<AbortController | null>(null);
  const resumeSimulationRef = useRef<SimulationResumePoint | null>(null);
  const degradedRef = useRef(false);
  const resumeSnapshotRef = useRef<ResumeSnapshotBundle | null>(null);
  const phaseBaseProgressRef = useRef(0);
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, []);
  return {
    lastAgentsRef,
    lastSimulationStateRef,
    lastHistoryRoundRef,
    abortControllerRef,
    resumeSimulationRef,
    degradedRef,
    resumeSnapshotRef,
    phaseBaseProgressRef,
  };
}

interface ConfirmDispatchParams {
  projectPath: string | undefined;
  baseLlmConfig: LlmConfig;
  refs: StorySimulationRefs;
  operationGenerationRef: RefObject<number>;
  t: TFunction;
  clearTransientErrorTimer: () => void;
  showCancellationError: (message: string, generation: number, signal: AbortSignal) => void;
  setIsCancelling: (v: boolean) => void;
  addDebugTrace: (trace: SimulationDebugTrace) => void;
}

function dispatchConfirmSimulationFlow(params: ConfirmDispatchParams): Promise<void> {
  const s = useStorySimulationStore.getState();
  return runConfirmSimulationFlow({
    projectPath: params.projectPath,
    baseLlmConfig: params.baseLlmConfig,
    ...params.refs,
    operationGenerationRef: params.operationGenerationRef,
    t: params.t,
    clearTransientErrorTimer: params.clearTransientErrorTimer,
    showCancellationError: params.showCancellationError,
    setIsCancelling: params.setIsCancelling,
    addDebugTrace: params.addDebugTrace,
    currentFramework: s.currentFramework,
    mode: s.mode,
    targetWords: s.targetWords,
    sourceChapters: s.sourceChapters,
    simulationRounds: s.simulationRounds,
    userIdea: s.userIdea,
    extractionResult: s.extractionResult,
    dynamicEventPool: s.dynamicEventPool,
    setError: s.setError,
    setTimelineEvents: s.setTimelineEvents,
    setDebugTraces: s.setDebugTraces,
    setCurrentRumors: s.setCurrentRumors,
    setPhase: s.setPhase,
    setProgress: s.setProgress,
    setExtractionResult: s.setExtractionResult,
    setCurrentReport: s.setCurrentReport,
    setCurrentAgents: s.setCurrentAgents,
    setSavedResults: s.setSavedResults,
    setTransientInfoMessage: s.setTransientInfoMessage,
    bumpListRefresh: s.bumpListRefresh,
    clearHistory: s.clearHistory,
    addHistoryEntry: s.addHistoryEntry,
    addTimelineEvent: s.addTimelineEvent,
  });
}

function handleContinuePartialResult(params: {
  resultId: string;
  savedResults: SavedSimulationResult[];
  refs: StorySimulationRefs;
  setDebugTraces: (traces: SimulationDebugTrace[]) => void;
  setShowHistoryModal: (v: boolean) => void;
  confirmDispatch: ConfirmDispatchParams;
}): void {
  const result = params.savedResults.find((r) => r.id === params.resultId);
  if (!result?.resume) return;
  const s = useStorySimulationStore.getState();
  s.setTimelineEvents(result.timelineEvents || []);
  params.setDebugTraces(result.debugTraces || []);
  s.setCurrentRumors(result.rumors || []);
  s.setCurrentReport(null);
  s.setCurrentDraft(null);
  if (result.agentSnapshot) {
    s.setCurrentAgents(
      tryRestoreSnapshotToMap(result.agentSnapshot, {
        lastAgentsRef: params.refs.lastAgentsRef,
        lastSimulationStateRef: params.refs.lastSimulationStateRef,
      }) ?? new Map(),
    );
  }
  params.refs.resumeSimulationRef.current = result.resume;
  params.refs.resumeSnapshotRef.current = {
    agentSnapshot: result.agentSnapshot,
    debugTraces: result.debugTraces,
    rumors: result.rumors,
  };
  s.setSelectedResultId(params.resultId);
  params.setShowHistoryModal(false);
  void dispatchConfirmSimulationFlow(params.confirmDispatch);
}

/**
 * 故事推演室主视图（重构后）。
 *
 * 单栏全宽布局：框架列表已迁移到左侧 SidebarPanel。
 * 主区域根据 phase 切换：配置 → 框架确认 → 推演（实时事件流）→ 报告 → 草稿。
 * 报告阶段可弹出 Agent 采访面板与角色对话。
 */
export function StorySimulationView() {
  const { t } = useTranslation();
  const projectPath = useWikiStore((s) => s.project?.path);
  const baseLlmConfig = useWikiStore((s) => s.llmConfig);

  const debugTraces = useStorySimulationStore((s) => s.debugTraces);
  const setDebugTraces = useStorySimulationStore((s) => s.setDebugTraces);
  const addDebugTrace = useStorySimulationStore((s) => s.addDebugTrace);
  const currentFramework = useStorySimulationStore((s) => s.currentFramework);
  const currentReport = useStorySimulationStore((s) => s.currentReport);
  const timelineEvents = useStorySimulationStore((s) => s.timelineEvents);
  const savedResults = useStorySimulationStore((s) => s.savedResults);
  const selectedResultId = useStorySimulationStore((s) => s.selectedResultId);
  const currentRumors = useStorySimulationStore((s) => s.currentRumors);
  const setError = useStorySimulationStore((s) => s.setError);
  const setTransientInfoMessage = useStorySimulationStore((s) => s.setTransientInfoMessage);

  const refs = useStorySimulationRefs();
  const [isCancelling, setIsCancelling] = useState(false);
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [reportViewTab, setReportViewTab] = useState<ReportViewTab>("report");
  const [draftViewTab, setDraftViewTab] = useState<DraftViewTab>("draft");

  const transient = useSimulationTransientError(setError);
  const actions = useSimulationFlowActions({
    projectPath, baseLlmConfig, currentFramework, currentReport, savedResults,
    selectedResultId, timelineEvents, currentRumors, debugTraces,
    lastAgentsRef: refs.lastAgentsRef, lastSimulationStateRef: refs.lastSimulationStateRef,
    abortControllerRef: refs.abortControllerRef, phaseBaseProgressRef: refs.phaseBaseProgressRef,
    operationGenerationRef: transient.operationGenerationRef, t,
    clearTransientErrorTimer: transient.clearTransientErrorTimer,
    showTransientError: transient.showTransientError, showCancellationError: transient.showCancellationError,
    setError, setIsCancelling, setShowHistoryModal, setReportViewTab, setDebugTraces,
    buildConflictDraft, pickConflictEvents,
  });
  const chat = useInterviewChat({
    projectPath, baseLlmConfig, currentFramework, selectedResultId, savedResults,
    lastAgentsRef: refs.lastAgentsRef, lastSimulationStateRef: refs.lastSimulationStateRef,
    t, setError, setTransientInfoMessage, showTransientError: transient.showTransientError,
  });

  const confirmDispatch: ConfirmDispatchParams = {
    projectPath, baseLlmConfig, refs,
    operationGenerationRef: transient.operationGenerationRef, t,
    clearTransientErrorTimer: transient.clearTransientErrorTimer,
    showCancellationError: transient.showCancellationError,
    setIsCancelling, addDebugTrace,
  };
  const handleCancel = () => {
    if (!refs.abortControllerRef.current) return;
    setIsCancelling(true);
    setError(t("storySimulation.savingPartial"));
    refs.abortControllerRef.current.abort();
  };

  return (
    <SimulationViewBody
      projectPath={projectPath}
      currentFramework={currentFramework}
      currentReport={currentReport}
      timelineEvents={timelineEvents}
      debugTraces={debugTraces}
      currentRumors={currentRumors}
      isCancelling={isCancelling}
      showHistoryModal={showHistoryModal}
      reportViewTab={reportViewTab}
      draftViewTab={draftViewTab}
      activeChatAgent={chat.activeChatAgent}
      agentChatMessages={chat.agentChatMessages}
      chatInput={chat.chatInput}
      chatSending={chat.chatSending}
      chatExporting={chat.chatExporting}
      chatSaving={chat.chatSaving}
      chatLogRef={chat.chatLogRef}
      onSetShowHistoryModal={setShowHistoryModal}
      onSetReportViewTab={setReportViewTab}
      onSetDraftViewTab={setDraftViewTab}
      onChatInputChange={chat.setChatInput}
      onCancel={handleCancel}
      onStart={() => void actions.handleStart()}
      onConfirmFramework={() => void dispatchConfirmSimulationFlow(confirmDispatch)}
      onRegenerateFramework={actions.handleRegenerateFramework}
      onSaveFramework={() => void actions.handleSaveFramework()}
      onSelectHistoryResult={actions.handleSelectHistoryResult}
      onContinuePartialResult={(resultId) => handleContinuePartialResult({
        resultId, savedResults, refs, setDebugTraces, setShowHistoryModal, confirmDispatch,
      })}
      onResimulate={actions.handleResimulate}
      onGenerateDraft={(branch) => void actions.handleGenerateDraft(branch)}
      onInterviewAgent={chat.handleInterviewAgent}
      onBackToReport={actions.handleBackToReport}
      onViewDraft={actions.handleViewDraft}
      onExtractConflictsToDraft={actions.handleExtractConflictsToDraft}
      onSendChat={() => void chat.handleSendChat()}
      onCloseChat={chat.handleCloseChat}
      onExportChat={() => void chat.handleExportChat()}
      onSaveChat={() => void chat.handleSaveChat()}
    />
  );
}
