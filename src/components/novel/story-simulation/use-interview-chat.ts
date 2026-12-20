import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { TFunction } from "i18next";
import { exportInterview, interviewAgent, saveInterview, serializeSimulationState } from "@/lib/novel/director"
import { resolveDefaultModel } from "@/lib/novel/tools"
import type {
  AgentChatMessage,
  NovelAgent,
  SimulationState,
  StoryFramework,
} from "@/lib/novel/director";
import { formatOperationError } from "@/lib/format-operation-error";
import { requestConfirm } from "@/lib/confirm-dialog";
import { toErrorMessage } from "@/lib/utils";
import { useStorySimulationStore, type SavedSimulationResult } from "@/stores/story-simulation-store";
import type { LlmConfig } from "@/stores/wiki-store";
import {
  restoreInterviewAgentsFromStorage,
  tryRestoreSnapshotToMap,
} from "./simulation-run-helpers";

interface UseInterviewChatParams {
  projectPath: string | undefined;
  baseLlmConfig: LlmConfig;
  currentFramework: StoryFramework | null;
  selectedResultId: string | null;
  savedResults: SavedSimulationResult[];
  lastAgentsRef: RefObject<NovelAgent[]>;
  lastSimulationStateRef: RefObject<SimulationState | null>;
  t: TFunction;
  setError: (err: string | null) => void;
  setTransientInfoMessage: (msg: string, ms: number) => void;
  showTransientError: (msg: string, ms: number) => void;
}

function resolveChatTargetAgent(params: {
  activeChatAgent: { id: string; name: string };
  selectedResultId: string | null;
  savedResults: SavedSimulationResult[];
  lastAgentsRef: RefObject<NovelAgent[]>;
  lastSimulationStateRef: RefObject<SimulationState | null>;
  t: TFunction;
  setError: (err: string | null) => void;
}): { agent: NovelAgent; simulationState: SimulationState } | null {
  if (!params.lastSimulationStateRef.current || params.lastAgentsRef.current.length === 0) {
    if (params.selectedResultId) {
      const result = params.savedResults.find((r) => r.id === params.selectedResultId);
      if (result?.agentSnapshot) {
        const restored = tryRestoreSnapshotToMap(result.agentSnapshot, {
          lastAgentsRef: params.lastAgentsRef,
          lastSimulationStateRef: params.lastSimulationStateRef,
          onError: (err) => {
            params.setError(
              params.t("storySimulation.restoreAgentFailed", {
                message: toErrorMessage(err),
              }),
            );
          },
        });
        if (!restored) return null;
      }
    }
    if (!params.lastSimulationStateRef.current || params.lastAgentsRef.current.length === 0) {
      params.setError(params.t("storySimulation.noAgentState"));
      return null;
    }
  }

  let agent = params.lastAgentsRef.current.find(
    (a) => a.characterId === params.activeChatAgent.id,
  );
  if (!agent) {
    agent = params.lastAgentsRef.current.find(
      (a) => a.name === params.activeChatAgent.name,
    );
  }
  if (!agent) {
    params.setError(
      params.t("storySimulation.agentNotFound", { name: params.activeChatAgent.name }),
    );
    return null;
  }
  return { agent, simulationState: params.lastSimulationStateRef.current };
}

let interviewPlaceholderSeq = 0;

interface InterviewStreamRefs {
  abortControllerRef: RefObject<AbortController | null>;
  activePlaceholderIdRef: RefObject<string | null>;
  chatStreamRef: RefObject<string>;
  flushTimerRef: RefObject<ReturnType<typeof setTimeout> | null>;
}

/** 仅当占位消息仍在当前 store 中时，写回已生成的局部文本或移除空占位消息，避免跨项目写穿。 */
function settleInterviewPlaceholder(placeholderId: string, partialText: string): void {
  const state = useStorySimulationStore.getState();
  const idx = state.agentChatMessages.findIndex((msg) => msg.id === placeholderId);
  if (idx === -1) return;
  if (partialText.length > 0) {
    const msgs = [...state.agentChatMessages];
    msgs[idx] = { ...msgs[idx], content: partialText };
    useStorySimulationStore.setState({ agentChatMessages: msgs });
  } else {
    useStorySimulationStore.setState({
      agentChatMessages: state.agentChatMessages.filter((msg) => msg.id !== placeholderId),
    });
  }
}

function abortAndSettleInterviewStream(
  refs: InterviewStreamRefs,
  settlePlaceholder: boolean,
): void {
  if (refs.flushTimerRef.current !== null) {
    clearTimeout(refs.flushTimerRef.current);
    refs.flushTimerRef.current = null;
  }
  const controller = refs.abortControllerRef.current;
  refs.abortControllerRef.current = null;
  const placeholderId = refs.activePlaceholderIdRef.current;
  refs.activePlaceholderIdRef.current = null;
  const partialText = refs.chatStreamRef.current;
  refs.chatStreamRef.current = "";
  if (settlePlaceholder && placeholderId) {
    settleInterviewPlaceholder(placeholderId, partialText);
  }
  controller?.abort();
}

async function streamAgentInterviewMessage(params: {
  text: string;
  agent: NovelAgent;
  simulationState: SimulationState;
  llmConfig: ReturnType<typeof resolveDefaultModel>;
  existingMessages: AgentChatMessage[];
  controller: AbortController;
  activePlaceholderIdRef: RefObject<string | null>;
  chatStreamRef: RefObject<string>;
  mountedRef: RefObject<boolean>;
  flushTimerRef: RefObject<ReturnType<typeof setTimeout> | null>;
  t: TFunction;
  addAgentChatMessage: (msg: AgentChatMessage) => void;
  setError: (err: string | null) => void;
}): Promise<void> {
  const placeholderId = `msg_${Date.now()}_${++interviewPlaceholderSeq}_stream`;
  const placeholder: AgentChatMessage = {
    id: placeholderId,
    role: "agent",
    agentId: params.agent.characterId,
    agentName: params.agent.name,
    content: "",
    timestamp: new Date().toISOString(),
  };
  // P0-5：末条独立更新（只替换 placeholder 那条，不碰其余消息引用）。
  const flushChatPlaceholder = () => {
    if (!params.mountedRef.current || params.controller.signal.aborted) return;
    const state = useStorySimulationStore.getState();
    const idx = state.agentChatMessages.findIndex((msg) => msg.id === placeholderId);
    if (idx === -1) return;
    const msgs = [...state.agentChatMessages];
    msgs[idx] = {
      ...msgs[idx],
      content: params.chatStreamRef.current,
    };
    useStorySimulationStore.setState({ agentChatMessages: msgs });
  };
  const clearFlushTimer = () => {
    if (params.flushTimerRef.current !== null) {
      clearTimeout(params.flushTimerRef.current);
      params.flushTimerRef.current = null;
    }
  };
  const clearActivePlaceholder = () => {
    if (params.activePlaceholderIdRef.current === placeholderId) {
      params.activePlaceholderIdRef.current = null;
    }
  };

  let settled = false
  try {
    const session = {
      agentId: params.agent.characterId,
      agentName: params.agent.name,
      messages: [...params.existingMessages],
    };

    params.addAgentChatMessage({
      id: `msg_${Date.now()}_user`,
      role: "user",
      content: params.text,
      timestamp: new Date().toISOString(),
    });
    params.addAgentChatMessage(placeholder);
    params.activePlaceholderIdRef.current = placeholderId;

    await interviewAgent({
      llmConfig: params.llmConfig,
      agent: params.agent,
      simulationState: params.simulationState,
      userPrompt: params.text,
      session,
      signal: params.controller.signal,
      onToken: (token) => {
        if (!params.mountedRef.current || params.controller.signal.aborted || settled) return;
        params.chatStreamRef.current += token;
        if (params.flushTimerRef.current !== null) return;
        params.flushTimerRef.current = setTimeout(() => {
          params.flushTimerRef.current = null;
          flushChatPlaceholder();
        }, 64);
      },
      onDone: () => {
        clearFlushTimer();
        if (params.controller.signal.aborted || settled) return;
        settled = true;
        flushChatPlaceholder();
        clearActivePlaceholder();
        params.chatStreamRef.current = "";
      },
      onError: (err) => {
        clearFlushTimer();
        if (params.controller.signal.aborted || settled) return;
        settled = true;
        settleInterviewPlaceholder(placeholderId, params.chatStreamRef.current);
        params.chatStreamRef.current = "";
        clearActivePlaceholder();
        if (params.mountedRef.current) params.setError(err.message);
      },
    });
  } catch (err) {
    clearFlushTimer();
    if (!params.controller.signal.aborted && !settled) {
      settled = true;
      settleInterviewPlaceholder(placeholderId, params.chatStreamRef.current);
      params.chatStreamRef.current = "";
      if (params.mountedRef.current) params.setError(formatOperationError(params.t, err));
    }
  } finally {
    clearFlushTimer();
    clearActivePlaceholder();
  }
}

async function exportInterviewChatSession(params: {
  activeChatAgent: { id: string; name: string };
  projectPath: string;
  agentChatMessages: AgentChatMessage[];
  t: TFunction;
  setTransientInfoMessage: (msg: string, ms: number) => void;
  setError: (err: string | null) => void;
  setChatExporting: (exporting: boolean) => void;
}): Promise<void> {
  params.setChatExporting(true);
  try {
    const filePath = await exportInterview(
      params.projectPath,
      params.activeChatAgent.name,
      params.agentChatMessages,
    );
    params.setTransientInfoMessage(
      params.t("storySimulation.chatExported", { path: filePath }),
      5000,
    );
  } catch (err) {
    params.setError(formatOperationError(params.t, err));
  } finally {
    params.setChatExporting(false);
  }
}

async function saveInterviewChatSession(params: {
  activeChatAgent: { id: string; name: string };
  projectPath: string;
  agentChatMessages: AgentChatMessage[];
  continuingInterviewId: string | null;
  currentFramework: StoryFramework | null;
  lastAgentsRef: RefObject<NovelAgent[]>;
  lastSimulationStateRef: RefObject<SimulationState | null>;
  t: TFunction;
  setContinuingInterviewId: (id: string | null) => void;
  setTransientInfoMessage: (msg: string, ms: number) => void;
  showTransientError: (msg: string, ms: number) => void;
  setChatSaving: (saving: boolean) => void;
}): Promise<void> {
  params.setChatSaving(true);
  try {
    const session = {
      agentId: params.activeChatAgent.id,
      agentName: params.activeChatAgent.name,
      messages: params.agentChatMessages,
    };
    const agentSnapshot =
      params.lastSimulationStateRef.current && params.lastAgentsRef.current.length > 0
        ? serializeSimulationState(
            params.lastSimulationStateRef.current,
            params.lastAgentsRef.current,
          )
        : undefined;
    let existingId: string | undefined;
    if (params.continuingInterviewId) {
      const choice = await requestConfirm(
        params.t("storySimulation.overwriteInterviewConfirm"),
      );
      if (choice) existingId = params.continuingInterviewId;
    }
    await saveInterview(params.projectPath, session, {
      frameworkId: params.currentFramework?.id,
      frameworkTitle: params.currentFramework?.title,
      agentSnapshot,
      existingId,
    });
    params.setContinuingInterviewId(null);
    params.setTransientInfoMessage(
      params.t("storySimulation.interviewSaved", { count: params.agentChatMessages.length }),
      3000,
    );
  } catch (err) {
    params.showTransientError(formatOperationError(params.t, err), 5000);
  } finally {
    params.setChatSaving(false);
  }
}

export function useInterviewChat(params: UseInterviewChatParams) {
  const {
    projectPath,
    baseLlmConfig,
    currentFramework,
    selectedResultId,
    savedResults,
    lastAgentsRef,
    lastSimulationStateRef,
    t,
    setError,
    setTransientInfoMessage,
    showTransientError,
  } = params;
  const activeChatAgent = useStorySimulationStore((s) => s.activeChatAgent);
  const agentChatMessages = useStorySimulationStore((s) => s.agentChatMessages);
  const continuingInterviewId = useStorySimulationStore((s) => s.continuingInterviewId);
  const setActiveChatAgent = useStorySimulationStore((s) => s.setActiveChatAgent);
  const addAgentChatMessage = useStorySimulationStore((s) => s.addAgentChatMessage);
  const clearAgentChat = useStorySimulationStore((s) => s.clearAgentChat);
  const setContinuingInterviewId = useStorySimulationStore((s) => s.setContinuingInterviewId);

  const [chatInput, setChatInput] = useState("");
  const [chatSending, setChatSending] = useState(false);
  const [chatExporting, setChatExporting] = useState(false);
  const [chatSaving, setChatSaving] = useState(false);
  const chatStreamRef = useRef("");
  const chatLogRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const activePlaceholderIdRef = useRef<string | null>(null);

  const abortActiveStream = useCallback((settlePlaceholder: boolean) => {
    abortAndSettleInterviewStream(
      { abortControllerRef, activePlaceholderIdRef, chatStreamRef, flushTimerRef },
      settlePlaceholder,
    );
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortActiveStream(true);
    };
  }, [abortActiveStream]);

  useEffect(() => {
    if (activeChatAgent && chatLogRef.current) {
      chatLogRef.current.scrollTop = chatLogRef.current.scrollHeight;
    }
  }, [agentChatMessages, activeChatAgent]);

  useEffect(() => {
    if (!continuingInterviewId || !projectPath) return;
    void restoreInterviewAgentsFromStorage(projectPath, continuingInterviewId, lastAgentsRef, lastSimulationStateRef);
  }, [continuingInterviewId, projectPath, lastAgentsRef, lastSimulationStateRef]);

  const handleCloseChat = () => {
    abortActiveStream(false);
    if (mountedRef.current) setChatSending(false);
    clearAgentChat();
  };

  const handleInterviewAgent = (agentId: string, agentName: string) => {
    handleCloseChat();
    setActiveChatAgent({ id: agentId, name: agentName });
  };

  const handleExportChat = async () => {
    if (!activeChatAgent || !projectPath || agentChatMessages.length === 0) return;
    await exportInterviewChatSession({
      activeChatAgent, projectPath, agentChatMessages, t, setTransientInfoMessage, setError, setChatExporting,
    });
  };

  const handleSaveChat = async () => {
    if (!activeChatAgent || !projectPath || agentChatMessages.length === 0) return;
    await saveInterviewChatSession({
      activeChatAgent, projectPath, agentChatMessages, continuingInterviewId, currentFramework,
      lastAgentsRef, lastSimulationStateRef, t, setContinuingInterviewId,
      setTransientInfoMessage, showTransientError, setChatSaving,
    });
  };

  const handleSendChat = async () => {
    const text = chatInput.trim();
    if (!text || chatSending || !activeChatAgent) return;
    const resolved = resolveChatTargetAgent({
      activeChatAgent, selectedResultId, savedResults, lastAgentsRef, lastSimulationStateRef, t, setError,
    });
    if (!resolved) return;

    abortActiveStream(true);
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setChatInput("");
    setChatSending(true);
    chatStreamRef.current = "";
    try {
      await streamAgentInterviewMessage({
        text, agent: resolved.agent, simulationState: resolved.simulationState,
        llmConfig: resolveDefaultModel(baseLlmConfig), existingMessages: agentChatMessages,
        controller, activePlaceholderIdRef, chatStreamRef, mountedRef, flushTimerRef,
        t, addAgentChatMessage, setError,
      });
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
        if (mountedRef.current) setChatSending(false);
      }
    }
  };

  return {
    activeChatAgent, agentChatMessages, chatInput, setChatInput, chatSending, chatExporting, chatSaving,
    chatLogRef, handleInterviewAgent, handleCloseChat, handleExportChat, handleSaveChat, handleSendChat,
  };
}
