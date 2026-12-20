import type { RefObject } from "react";
import type { TFunction } from "i18next";
import { buildAgents, deserializeSimulationSnapshot, extractStoryContent, generateDynamicEventPool, generateSimulationReport, generateStoryDraft, generateStoryFramework, loadInterviews, loadSimulationResults, saveFramework, saveSimulationResult, serializeSimulationState } from "@/lib/novel/director"
import { resolveDefaultModel } from "@/lib/novel/tools"
import type {
  ExtractionResult,
  NovelAgent,
  RumorEvent,
  SerializedSimulationSnapshot,
  SimulationDebugTrace,
  SimulationHistoryEntry,
  SimulationMode,
  SimulationReport,
  SimulationResumePoint,
  SimulationState,
  StagedEventPool,
  StoryBranch,
  StoryDraft,
  StoryFramework,
  TimelineEvent,
} from "@/lib/novel/director";
import { formatOperationError } from "@/lib/format-operation-error";
import type { LlmConfig } from "@/stores/wiki-store";
import {
  useStorySimulationStore,
  type SavedSimulationResult,
} from "@/stores/story-simulation-store";

export type SimulationPhase = ReturnType<typeof useStorySimulationStore.getState>["phase"];
export type SimulationEventList = Parameters<typeof generateSimulationReport>[0]["events"];

export interface ResumeSnapshotBundle {
  agentSnapshot?: SerializedSimulationSnapshot | null;
  debugTraces?: SimulationDebugTrace[];
  rumors?: RumorEvent[];
}

export type ReportViewTab = "report" | "timeline" | "overview" | "rumors" | "clues";
export type DraftViewTab = "draft" | ReportViewTab;

export function mapSavedResultsList(
  frameworkId: string,
  results: Awaited<ReturnType<typeof loadSimulationResults>>,
): SavedSimulationResult[] {
  return results.map((r) => ({
    id: r.id,
    frameworkId,
    report: r.report,
    draft: r.draft,
    timelineEvents: r.timelineEvents,
    agentSnapshot: r.agentSnapshot,
    rumors: r.rumors,
    debugTraces: r.debugTraces,
    status: r.status,
    partialReason: r.partialReason,
    resume: r.resume,
    createdAt: r.report.createdAt,
  }));
}

export function tryRestoreSnapshotToMap(
  agentSnapshot: SerializedSimulationSnapshot,
  options?: {
    lastAgentsRef?: RefObject<NovelAgent[]>;
    lastSimulationStateRef?: RefObject<SimulationState | null>;
    onError?: (err: unknown) => void;
  },
): Map<string, NovelAgent> | null {
  try {
    const { agents, state } = deserializeSimulationSnapshot(agentSnapshot);
    if (options?.lastAgentsRef) options.lastAgentsRef.current = agents;
    if (options?.lastSimulationStateRef) options.lastSimulationStateRef.current = state;
    return new Map(agents.map((a) => [a.characterId, a]));
  } catch (err) {
    options?.onError?.(err);
    return null;
  }
}

export async function restoreInterviewAgentsFromStorage(
  projectPath: string,
  continuingInterviewId: string,
  lastAgentsRef: RefObject<NovelAgent[]>,
  lastSimulationStateRef: RefObject<SimulationState | null>,
): Promise<void> {
  try {
    const interviews = await loadInterviews(projectPath);
    const interview = interviews.find((i) => i.id === continuingInterviewId);
    if (interview?.agentSnapshot) {
      const { agents, state } = deserializeSimulationSnapshot(interview.agentSnapshot);
      lastAgentsRef.current = agents;
      lastSimulationStateRef.current = state;
      return;
    }
    if (interview?.frameworkId) {
      const results = await loadSimulationResults(projectPath, interview.frameworkId);
      for (const r of results) {
        if (r.agentSnapshot) {
          const { agents, state } = deserializeSimulationSnapshot(r.agentSnapshot);
          lastAgentsRef.current = agents;
          lastSimulationStateRef.current = state;
          return;
        }
      }
    }
  } catch (err) {
    console.error("Failed to restore agent state:", err);
  }
}

export function createHistoryEntryFromTrace(
  trace: SimulationDebugTrace,
): SimulationHistoryEntry {
  const agentStates: SimulationHistoryEntry["agentStates"] = {};
  for (const [id, agent] of trace.activeAgents) {
    agentStates[id] = {
      name: agent.name,
      sentiments: Array.from(agent.memory.sentiments.entries()) as [string, number][],
      knownSecrets: Array.from(agent.memory.knownSecrets),
      observedEvents: [...agent.memory.observedEvents],
    };
  }
  return {
    round: trace.round,
    nodeIndex: trace.nodeIndex,
    nodeTitle: trace.nodeTitle,
    agentStates,
    eventCount: trace.blackboard.totalEventCount,
    rumorCount: trace.blackboard.rumorCount,
  };
}

export async function persistAndRefreshSimulationResult(params: {
  projectPath: string;
  frameworkId: string;
  report: SimulationReport;
  draft: StoryDraft | undefined;
  timelineEvents: TimelineEvent[];
  rumors: RumorEvent[];
  debugTraces: SimulationDebugTrace[];
  snapshotState: SimulationState | null;
  agents: NovelAgent[];
  extraOptions?: { status: "degraded"; partialReason: string };
  setSavedResults: (results: SavedSimulationResult[]) => void;
  errorLogLabel: string;
}): Promise<void> {
  try {
    const agentSnapshot = params.snapshotState
      ? serializeSimulationState(params.snapshotState, params.agents)
      : undefined;
    await saveSimulationResult(
      params.projectPath,
      params.frameworkId,
      params.report,
      params.draft,
      params.timelineEvents,
      agentSnapshot,
      params.rumors,
      params.debugTraces,
      params.extraOptions,
    );
    const results = await loadSimulationResults(params.projectPath, params.frameworkId);
    params.setSavedResults(mapSavedResultsList(params.frameworkId, results));
  } catch (saveErr) {
    console.error(params.errorLogLabel, saveErr);
  }
}

export async function prepareConfirmSimulationInputs(params: {
  projectPath: string;
  currentFramework: StoryFramework;
  frameworks: StoryFramework[];
  extractionResult: ExtractionResult | null;
  sourceChapters: number;
  baseLlmConfig: LlmConfig;
  resumePoint: SimulationResumePoint | null;
  resumeSnapshot: ResumeSnapshotBundle | null;
  phaseBaseProgressRef: RefObject<number>;
  t: TFunction;
  setPhase: (phase: SimulationPhase) => void;
  setProgress: (progress: number, label: string) => void;
  setExtractionResult: (extraction: ExtractionResult) => void;
  bumpListRefresh: () => void;
}): Promise<{
  extraction: ExtractionResult;
  agents: NovelAgent[];
  llmConfig: ReturnType<typeof resolveDefaultModel>;
}> {
  let extraction = params.extractionResult;
  if (!extraction) {
    const llmConfig = resolveDefaultModel(params.baseLlmConfig);
    params.setPhase("extracting");
    params.phaseBaseProgressRef.current = 0;
    params.setProgress(0, params.t("storySimulation.extracting"));
    extraction = await extractStoryContent(params.projectPath, {
      sourceChapters: params.sourceChapters,
      llmConfig,
      onProgress: (p, label) => params.setProgress(p, label),
    });
    params.setExtractionResult(extraction);
  }

  const existing = params.frameworks.find((f) => f.id === params.currentFramework.id);
  if (!existing) {
    await saveFramework(params.projectPath, params.currentFramework);
    params.bumpListRefresh();
  }

  params.setPhase("simulating");
  params.phaseBaseProgressRef.current = 50;
  params.setProgress(50, params.t("storySimulation.simulating"));

  let agents = buildAgents(extraction, params.currentFramework);
  if (params.resumePoint && params.resumeSnapshot?.agentSnapshot) {
    try {
      agents = deserializeSimulationSnapshot(params.resumeSnapshot.agentSnapshot).agents;
    } catch {
      // 快照损坏时回退为重新构建角色，避免继续推演入口直接失败。
    }
  }
  if (agents.length === 0) {
    throw new Error(params.t("storySimulation.noAgentsExtracted"));
  }
  return {
    extraction,
    agents,
    llmConfig: resolveDefaultModel(params.baseLlmConfig),
  };
}

export async function runConfirmReportGeneration(params: {
  collectedTimeline: TimelineEvent[];
  agents: NovelAgent[];
  events: SimulationEventList;
  framework: StoryFramework;
  mode: SimulationMode;
  llmConfig: ReturnType<typeof resolveDefaultModel>;
  signal: AbortSignal;
  lastSimulationStateRef: RefObject<SimulationState | null>;
  phaseBaseProgressRef: RefObject<number>;
  t: TFunction;
  setPhase: (phase: SimulationPhase) => void;
  setProgress: (progress: number, label: string) => void;
}): Promise<{ report: SimulationReport; reportStart: number }> {
  params.lastSimulationStateRef.current = {
    currentRound: 0,
    timelineEvents: params.collectedTimeline,
    activeAgents: new Map(params.agents.map((a) => [a.characterId, a])),
    worldState: {},
    directorEnabled: false,
    nextNodeInjectionMap: new Map(),
  };
  params.setPhase("report-generating");
  params.phaseBaseProgressRef.current = 80;
  params.setProgress(80, params.t("storySimulation.generatingReport"));
  const reportStart = Date.now();
  const report = await generateSimulationReport({
    events: params.events,
    framework: params.framework,
    mode: params.mode,
    llmConfig: params.llmConfig,
    onProgress: (label) => params.setProgress(params.phaseBaseProgressRef.current, label),
    signal: params.signal,
  });
  return { report, reportStart };
}

export async function executeStartExtractionAndFramework(params: {
  projectPath: string;
  baseLlmConfig: LlmConfig;
  sourceChapters: number;
  mode: SimulationMode;
  targetWords: number;
  userIdea: string;
  phaseBaseProgressRef: RefObject<number>;
  t: TFunction;
  setError: (err: string | null) => void;
  setCurrentFramework: (framework: StoryFramework | null) => void;
  setTimelineEvents: (events: TimelineEvent[]) => void;
  setDebugTraces: (traces: SimulationDebugTrace[]) => void;
  setPhase: (phase: SimulationPhase) => void;
  setProgress: (progress: number, label: string) => void;
  setExtractionResult: (extraction: ExtractionResult) => void;
  setDynamicEventPool: (pool: string[] | StagedEventPool) => void;
}): Promise<void> {
  params.setError(null);
  params.setCurrentFramework(null);
  params.setTimelineEvents([]);
  params.setDebugTraces([]);
  try {
    const llmConfig = resolveDefaultModel(params.baseLlmConfig);
    params.setPhase("extracting");
    params.phaseBaseProgressRef.current = 0;
    params.setProgress(0, params.t("storySimulation.extracting"));
    const extraction: ExtractionResult = await extractStoryContent(params.projectPath, {
      sourceChapters: params.sourceChapters,
      llmConfig,
      onProgress: (p, label) => params.setProgress(p, label),
    });
    params.setExtractionResult(extraction);

    const characterNames = extraction.characters.map((c) => c.name);
    const eventPool = await generateDynamicEventPool({
      llmConfig,
      worldRules: extraction.worldRules,
      characters: characterNames,
    });
    params.setDynamicEventPool(eventPool);

    params.setPhase("framework-generating");
    params.phaseBaseProgressRef.current = 30;
    params.setProgress(30, params.t("storySimulation.generatingFramework"));
    const framework: StoryFramework = await generateStoryFramework({
      extraction,
      mode: params.mode,
      targetWords: params.targetWords,
      userIdea: params.userIdea || undefined,
      llmConfig,
      onProgress: (label) => params.setProgress(params.phaseBaseProgressRef.current, label),
    });
    params.setCurrentFramework(framework);
    params.setPhase("framework-confirming");
  } catch (err) {
    params.setError(formatOperationError(params.t, err));
    params.setPhase("configuring");
  }
}

export async function executeDraftGeneration(params: {
  projectPath: string;
  currentFramework: StoryFramework;
  currentReport: SimulationReport;
  branch: StoryBranch;
  baseLlmConfig: LlmConfig;
  timelineEvents: TimelineEvent[];
  currentRumors: RumorEvent[];
  debugTraces: SimulationDebugTrace[];
  lastSimulationStateRef: RefObject<SimulationState | null>;
  lastAgentsRef: RefObject<NovelAgent[]>;
  abortControllerRef: RefObject<AbortController | null>;
  phaseBaseProgressRef: RefObject<number>;
  operationGenerationRef: RefObject<number>;
  t: TFunction;
  clearTransientErrorTimer: () => void;
  showCancellationError: (message: string, generation: number, signal: AbortSignal) => void;
  setError: (err: string | null) => void;
  setIsCancelling: (cancelling: boolean) => void;
  setPhase: (phase: SimulationPhase) => void;
  setProgress: (progress: number, label: string) => void;
  setCurrentDraft: (draft: StoryDraft | null) => void;
  setSavedResults: (results: SavedSimulationResult[]) => void;
}): Promise<void> {
  params.clearTransientErrorTimer();
  const operationGeneration = ++params.operationGenerationRef.current;
  params.setError(null);
  params.setIsCancelling(false);
  const ac = new AbortController();
  params.abortControllerRef.current = ac;

  try {
    params.setPhase("draft-generating");
    params.phaseBaseProgressRef.current = 90;
    params.setProgress(90, params.t("storySimulation.generatingDraft"));
    const llmConfig = resolveDefaultModel(params.baseLlmConfig);
    const draft = await generateStoryDraft({
      framework: params.currentFramework,
      report: params.currentReport,
      selectedBranch: params.branch,
      llmConfig,
      nodeTimelineEvents: params.timelineEvents,
      onProgress: (label) => params.setProgress(params.phaseBaseProgressRef.current, label),
      signal: ac.signal,
    });

    if (ac.signal.aborted) {
      params.setPhase("report-viewing");
      params.showCancellationError(
        params.t("storySimulation.draftCancelled"),
        operationGeneration,
        ac.signal,
      );
      return;
    }

    params.setCurrentDraft(draft);
    params.setPhase("draft-viewing");

    await persistAndRefreshSimulationResult({
      projectPath: params.projectPath,
      frameworkId: params.currentFramework.id,
      report: params.currentReport,
      draft,
      timelineEvents: params.timelineEvents,
      rumors: params.currentRumors,
      debugTraces: params.debugTraces,
      snapshotState: params.lastSimulationStateRef.current,
      agents: params.lastAgentsRef.current,
      setSavedResults: params.setSavedResults,
      errorLogLabel: "Failed to update simulation result draft:",
    });
  } catch (err) {
    if (ac.signal.aborted) {
      params.setPhase("report-viewing");
      params.showCancellationError(
        params.t("storySimulation.draftCancelled"),
        operationGeneration,
        ac.signal,
      );
    } else {
      params.setError(formatOperationError(params.t, err));
      params.setPhase("report-viewing");
    }
  } finally {
    params.setIsCancelling(false);
    params.abortControllerRef.current = null;
  }
}
