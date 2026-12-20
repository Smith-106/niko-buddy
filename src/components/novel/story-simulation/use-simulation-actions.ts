import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { TFunction } from "i18next";
import { saveFramework } from "@/lib/novel/director"
import type {
  NovelAgent,
  RumorEvent,
  SimulationDebugTrace,
  SimulationMode,
  SimulationReport,
  SimulationState,
  StagedEventPool,
  StoryBranch,
  StoryDraft,
  StoryFramework,
  TimelineEvent,
} from "@/lib/novel/director";
import { formatOperationError } from "@/lib/format-operation-error";
import { useStorySimulationStore, type SavedSimulationResult } from "@/stores/story-simulation-store";
import type { LlmConfig } from "@/stores/wiki-store";
import {
  executeDraftGeneration,
  executeStartExtractionAndFramework,
  tryRestoreSnapshotToMap,
  type ReportViewTab,
  type SimulationPhase,
} from "./simulation-run-helpers";

interface UseSimulationFlowActionsParams {
  projectPath: string | undefined;
  baseLlmConfig: LlmConfig;
  currentFramework: StoryFramework | null;
  currentReport: SimulationReport | null;
  savedResults: SavedSimulationResult[];
  selectedResultId: string | null;
  timelineEvents: TimelineEvent[];
  currentRumors: RumorEvent[];
  debugTraces: SimulationDebugTrace[];
  lastAgentsRef: RefObject<NovelAgent[]>;
  lastSimulationStateRef: RefObject<SimulationState | null>;
  abortControllerRef: RefObject<AbortController | null>;
  phaseBaseProgressRef: RefObject<number>;
  operationGenerationRef: RefObject<number>;
  t: TFunction;
  clearTransientErrorTimer: () => void;
  showTransientError: (message: string, durationMs: number) => void;
  showCancellationError: (message: string, generation: number, signal: AbortSignal) => void;
  setError: (err: string | null) => void;
  setIsCancelling: (cancelling: boolean) => void;
  setShowHistoryModal: (show: boolean) => void;
  setReportViewTab: (tab: ReportViewTab) => void;
  setDebugTraces: (traces: SimulationDebugTrace[]) => void;
  buildConflictDraft: (events: TimelineEvent[], frameworkId: string) => StoryDraft;
  pickConflictEvents: (events: TimelineEvent[]) => TimelineEvent[];
}

export function useSimulationTransientError(setError: (err: string | null) => void) {
  const transientErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const operationGenerationRef = useRef(0);
  const transientErrorOwnerMountedRef = useRef(false);

  const clearTransientErrorTimer = useCallback(() => {
    if (transientErrorTimerRef.current !== null) {
      clearTimeout(transientErrorTimerRef.current);
      transientErrorTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    transientErrorOwnerMountedRef.current = true;
    return () => {
      transientErrorOwnerMountedRef.current = false;
      operationGenerationRef.current += 1;
      clearTransientErrorTimer();
    };
  }, [clearTransientErrorTimer]);

  const showTransientError = useCallback(
    (message: string, durationMs: number, cancellationSignal?: AbortSignal) => {
      const generation = operationGenerationRef.current;
      clearTransientErrorTimer();
      const expectedRevision = useStorySimulationStore.getState().errorRevision + 1;
      setError(message);
      if (
        !transientErrorOwnerMountedRef.current ||
        useStorySimulationStore.getState().errorRevision !== expectedRevision
      ) {
        return;
      }
      const timer = setTimeout(() => {
        if (
          transientErrorTimerRef.current !== timer ||
          useStorySimulationStore.getState().errorRevision !== expectedRevision
        ) {
          return;
        }
        transientErrorTimerRef.current = null;
        if (
          operationGenerationRef.current === generation &&
          transientErrorOwnerMountedRef.current &&
          (!cancellationSignal || cancellationSignal.aborted) &&
          useStorySimulationStore.getState().error === message
        ) {
          setError(null);
        }
      }, durationMs);
      transientErrorTimerRef.current = timer;
    },
    [clearTransientErrorTimer, setError],
  );

  const showCancellationError = useCallback(
    (message: string, generation: number, signal: AbortSignal) => {
      if (operationGenerationRef.current !== generation || !signal.aborted) return;
      showTransientError(message, 3000, signal);
    },
    [showTransientError],
  );

  return {
    operationGenerationRef,
    clearTransientErrorTimer,
    showTransientError,
    showCancellationError,
  };
}

function useRestoreSelectedResultSnapshot(options: {
  selectedResultId: string | null;
  savedResults: SavedSimulationResult[];
  lastAgentsRef: RefObject<NovelAgent[]>;
  lastSimulationStateRef: RefObject<SimulationState | null>;
  setDebugTraces: (traces: SimulationDebugTrace[]) => void;
  setCurrentAgents: (agents: Map<string, NovelAgent>) => void;
  setTimelineEvents: (events: TimelineEvent[]) => void;
  setCurrentRumors: (rumors: RumorEvent[]) => void;
}): void {
  const {
    selectedResultId,
    savedResults,
    lastAgentsRef,
    lastSimulationStateRef,
    setDebugTraces,
    setCurrentAgents,
    setTimelineEvents,
    setCurrentRumors,
  } = options;

  // 选择历史结果时，反序列化恢复 agent 状态以支持采访。
  useEffect(() => {
    if (!selectedResultId) return;
    const result = savedResults.find((r) => r.id === selectedResultId);
    if (!result) return;
    if (result.agentSnapshot) {
      const restored = tryRestoreSnapshotToMap(result.agentSnapshot, {
        lastAgentsRef,
        lastSimulationStateRef,
        onError: (err) => console.error("Failed to deserialize simulation history result:", err),
      });
      if (restored) setCurrentAgents(restored);
    }
    if (result.timelineEvents) setTimelineEvents(result.timelineEvents);
    if (result.rumors) setCurrentRumors(result.rumors);
    if (result.debugTraces) setDebugTraces(result.debugTraces);
  }, [
    selectedResultId,
    savedResults,
    lastAgentsRef,
    lastSimulationStateRef,
    setDebugTraces,
    setCurrentAgents,
    setTimelineEvents,
    setCurrentRumors,
  ]);
}

function applySelectedHistoryResultToStore(
  resultId: string,
  result: SavedSimulationResult,
  setters: {
    setCurrentReport: (r: SimulationReport | null) => void;
    setCurrentDraft: (d: StoryDraft | null) => void;
    setTimelineEvents: (e: TimelineEvent[]) => void;
    setCurrentRumors: (r: RumorEvent[]) => void;
    setDebugTraces: (d: SimulationDebugTrace[]) => void;
    setCurrentAgents: (a: Map<string, NovelAgent>) => void;
    setSelectedResultId: (id: string) => void;
    setShowHistoryModal: (show: boolean) => void;
    setReportViewTab: (tab: ReportViewTab) => void;
    setPhase: (phase: SimulationPhase) => void;
  },
): void {
  setters.setCurrentReport(result.report);
  setters.setCurrentDraft(result.draft || null);
  setters.setTimelineEvents(result.timelineEvents || []);
  setters.setCurrentRumors(result.rumors || []);
  setters.setDebugTraces(result.debugTraces || []);
  setters.setCurrentAgents(
    (result.agentSnapshot ? tryRestoreSnapshotToMap(result.agentSnapshot) : null) ?? new Map(),
  );
  setters.setSelectedResultId(resultId);
  setters.setShowHistoryModal(false);
  if ((result.status ?? "complete") !== "complete") {
    setters.setReportViewTab("timeline");
  }
  setters.setPhase("report-viewing");
}

async function runStartSimulationAction(
  params: UseSimulationFlowActionsParams,
  storeArgs: {
    sourceChapters: number;
    mode: SimulationMode;
    targetWords: number;
    userIdea: string;
    setCurrentFramework: (framework: StoryFramework | null) => void;
    setTimelineEvents: (events: TimelineEvent[]) => void;
    setPhase: (phase: SimulationPhase) => void;
    setProgress: (progress: number, label: string) => void;
    setExtractionResult: (extraction: import("@/lib/novel/director").ExtractionResult) => void;
    setDynamicEventPool: (pool: string[] | StagedEventPool) => void;
  },
): Promise<void> {
  if (!params.projectPath) {
    params.setError(params.t("storySimulation.openProjectFirst"));
    return;
  }
  await executeStartExtractionAndFramework({
    projectPath: params.projectPath,
    baseLlmConfig: params.baseLlmConfig,
    sourceChapters: storeArgs.sourceChapters,
    mode: storeArgs.mode,
    targetWords: storeArgs.targetWords,
    userIdea: storeArgs.userIdea,
    phaseBaseProgressRef: params.phaseBaseProgressRef,
    t: params.t,
    setError: params.setError,
    setCurrentFramework: storeArgs.setCurrentFramework,
    setTimelineEvents: storeArgs.setTimelineEvents,
    setDebugTraces: params.setDebugTraces,
    setPhase: storeArgs.setPhase,
    setProgress: storeArgs.setProgress,
    setExtractionResult: storeArgs.setExtractionResult,
    setDynamicEventPool: storeArgs.setDynamicEventPool,
  });
}

async function runGenerateDraftAction(
  params: UseSimulationFlowActionsParams,
  branch: StoryBranch,
  setters: {
    setPhase: (phase: SimulationPhase) => void;
    setProgress: (progress: number, label: string) => void;
    setCurrentDraft: (draft: StoryDraft | null) => void;
    setSavedResults: (results: SavedSimulationResult[]) => void;
  },
): Promise<void> {
  if (!params.projectPath || !params.currentFramework || !params.currentReport) {
    params.clearTransientErrorTimer();
    params.operationGenerationRef.current += 1;
    params.setError(params.t("storySimulation.missingDraftInputs"));
    return;
  }
  await executeDraftGeneration({
    projectPath: params.projectPath,
    currentFramework: params.currentFramework,
    currentReport: params.currentReport,
    branch,
    baseLlmConfig: params.baseLlmConfig,
    timelineEvents: params.timelineEvents,
    currentRumors: params.currentRumors,
    debugTraces: params.debugTraces,
    lastSimulationStateRef: params.lastSimulationStateRef,
    lastAgentsRef: params.lastAgentsRef,
    abortControllerRef: params.abortControllerRef,
    phaseBaseProgressRef: params.phaseBaseProgressRef,
    operationGenerationRef: params.operationGenerationRef,
    t: params.t,
    clearTransientErrorTimer: params.clearTransientErrorTimer,
    showCancellationError: params.showCancellationError,
    setError: params.setError,
    setIsCancelling: params.setIsCancelling,
    setPhase: setters.setPhase,
    setProgress: setters.setProgress,
    setCurrentDraft: setters.setCurrentDraft,
    setSavedResults: setters.setSavedResults,
  });
}

export function useSimulationFlowActions(params: UseSimulationFlowActionsParams) {
  const mode = useStorySimulationStore((s) => s.mode);
  const userIdea = useStorySimulationStore((s) => s.userIdea);
  const targetWords = useStorySimulationStore((s) => s.targetWords);
  const sourceChapters = useStorySimulationStore((s) => s.sourceChapters);
  const currentDraft = useStorySimulationStore((s) => s.currentDraft);
  const setPhase = useStorySimulationStore((s) => s.setPhase);
  const setExtractionResult = useStorySimulationStore((s) => s.setExtractionResult);
  const setCurrentFramework = useStorySimulationStore((s) => s.setCurrentFramework);
  const setCurrentReport = useStorySimulationStore((s) => s.setCurrentReport);
  const setCurrentDraft = useStorySimulationStore((s) => s.setCurrentDraft);
  const setProgress = useStorySimulationStore((s) => s.setProgress);
  const setTimelineEvents = useStorySimulationStore((s) => s.setTimelineEvents);
  const setDynamicEventPool = useStorySimulationStore((s) => s.setDynamicEventPool);
  const setCurrentRumors = useStorySimulationStore((s) => s.setCurrentRumors);
  const setCurrentAgents = useStorySimulationStore((s) => s.setCurrentAgents);
  const setSelectedResultId = useStorySimulationStore((s) => s.setSelectedResultId);
  const setSavedResults = useStorySimulationStore((s) => s.setSavedResults);
  const bumpListRefresh = useStorySimulationStore((s) => s.bumpListRefresh);

  useRestoreSelectedResultSnapshot({
    selectedResultId: params.selectedResultId,
    savedResults: params.savedResults,
    lastAgentsRef: params.lastAgentsRef,
    lastSimulationStateRef: params.lastSimulationStateRef,
    setDebugTraces: params.setDebugTraces,
    setCurrentAgents,
    setTimelineEvents,
    setCurrentRumors,
  });

  const handleStart = () =>
    runStartSimulationAction(params, {
      sourceChapters,
      mode,
      targetWords,
      userIdea,
      setCurrentFramework,
      setTimelineEvents,
      setPhase,
      setProgress,
      setExtractionResult,
      setDynamicEventPool,
    });

  const handleSaveFramework = async () => {
    if (!params.projectPath || !params.currentFramework) return;
    try {
      await saveFramework(params.projectPath, params.currentFramework);
      bumpListRefresh();
    } catch (err) {
      params.setError(formatOperationError(params.t, err));
    }
  };

  const handleSelectHistoryResult = (resultId: string) => {
    const result = params.savedResults.find((r) => r.id === resultId);
    if (!result) return;
    applySelectedHistoryResultToStore(resultId, result, {
      setCurrentReport,
      setCurrentDraft,
      setTimelineEvents,
      setCurrentRumors,
      setDebugTraces: params.setDebugTraces,
      setCurrentAgents,
      setSelectedResultId,
      setShowHistoryModal: params.setShowHistoryModal,
      setReportViewTab: params.setReportViewTab,
      setPhase,
    });
  };

  const handleExtractConflictsToDraft = () => {
    params.clearTransientErrorTimer();
    if (params.pickConflictEvents(params.timelineEvents).length === 0) {
      params.showTransientError(params.t("storySimulation.noConflictActions"), 3000);
      return;
    }
    params.setError(null);
    setCurrentDraft(
      params.buildConflictDraft(params.timelineEvents, params.currentFramework?.id ?? "extracted"),
    );
    setPhase("draft-viewing");
  };

  return {
    handleStart,
    handleSaveFramework,
    handleSelectHistoryResult,
    handleRegenerateFramework: () => {
      void handleStart();
    },
    handleResimulate: () => {
      setTimelineEvents([]);
      params.setDebugTraces([]);
      setCurrentReport(null);
      setPhase("framework-confirming");
    },
    handleGenerateDraft: (branch: StoryBranch) =>
      runGenerateDraftAction(params, branch, {
        setPhase,
        setProgress,
        setCurrentDraft,
        setSavedResults,
      }),
    handleBackToReport: () => setPhase("report-viewing"),
    handleViewDraft: () => {
      if (currentDraft) setPhase("draft-viewing");
    },
    handleExtractConflictsToDraft,
  };
}
