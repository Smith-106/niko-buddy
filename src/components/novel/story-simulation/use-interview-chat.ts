import { useEffect, useRef, useState, type RefObject } from "react";
import type { TFunction } from "i18next";
import {
  exportInterview,
  interviewAgent,
  resolveDefaultModel,
  saveInterview,
  serializeSimulationState,
} from "@/lib/novel";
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

async function streamAgentInterviewMessage(params: {
  text: string;
  agent: NovelAgent;
  simulationState: SimulationState;
  llmConfig: ReturnType<typeof resolveDefaultModel>;
  existingMessages: AgentChatMessage[];
  chatStreamRef: RefObject<string>;
  mountedRef: RefObject<boolean>;
  flushTimerRef: RefObject<ReturnType<typeof setTimeout> | null>;
  t: TFunction;
  addAgentChatMessage: (msg: AgentChatMessage) => void;
  setError: (err: string | null) => void;
}): Promise<void> {
  const placeholderId = `msg_${Date.now()}_stream`;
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
    if (!params.mountedRef.current) return;
    const state = useStorySimulationStore.getState();
    const msgs = [...state.agentChatMessages];
    const lastIdx = msgs.length - 1;
    if (lastIdx >= 0 && msgs[lastIdx].id === placeholderId) {
      msgs[lastIdx] = {
        ...msgs[lastIdx],
        content: params.chatStreamRef.current,
      };
      useStorySimulationStore.setState({ agentChatMessages: msgs });
    }
  };
  const clearFlushTimer = () => {
    if (params.flushTimerRef.current !== null) {
      clearTimeout(params.flushTimerRef.current);
      params.flushTimerRef.current = null;
    }
  };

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

    await interviewAgent({
      llmConfig: params.llmConfig,
      agent: params.agent,
      simulationState: params.simulationState,
      userPrompt: params.text,
      session,
      onToken: (token) => {
        if (!params.mountedRef.current) return;
        params.chatStreamRef.current += token;
        if (params.flushTimerRef.current !== null) return;
        params.flushTimerRef.current = setTimeout(() => {
          params.flushTimerRef.current = null;
          flushChatPlaceholder();
        }, 64);
      },
      onDone: () => {
        clearFlushTimer();
        flushChatPlaceholder();
      },
      onError: (err) => {
        clearFlushTimer();
        flushChatPlaceholder();
        if (params.mountedRef.current) params.setError(err.message);
      },
    });
  } catch (err) {
    if (params.mountedRef.current) params.setError(formatOperationError(params.t, err));
  } finally {
    clearFlushTimer();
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (activeChatAgent && chatLogRef.current) {
      chatLogRef.current.scrollTop = chatLogRef.current.scrollHeight;
    }
  }, [agentChatMessages, activeChatAgent]);

  useEffect(() => {
    if (!continuingInterviewId || !params.projectPath) return;
    void restoreInterviewAgentsFromStorage(
      params.projectPath,
      continuingInterviewId,
      params.lastAgentsRef,
      params.lastSimulationStateRef,
    );
  }, [
    continuingInterviewId,
    params.projectPath,
    params.lastAgentsRef,
    params.lastSimulationStateRef,
  ]);

  const handleInterviewAgent = (agentId: string, agentName: string) => {
    clearAgentChat();
    setActiveChatAgent({ id: agentId, name: agentName });
  };

  const handleExportChat = async () => {
    if (!activeChatAgent || !params.projectPath || agentChatMessages.length === 0) return;
    setChatExporting(true);
    try {
      const filePath = await exportInterview(
        params.projectPath,
        activeChatAgent.name,
        agentChatMessages,
      );
      params.setTransientInfoMessage(
        params.t("storySimulation.chatExported", { path: filePath }),
        5000,
      );
    } catch (err) {
      params.setError(formatOperationError(params.t, err));
    } finally {
      setChatExporting(false);
    }
  };

  const handleSaveChat = async () => {
    if (!activeChatAgent || !params.projectPath || agentChatMessages.length === 0) return;
    await saveInterviewChatSession({
      activeChatAgent,
      projectPath: params.projectPath,
      agentChatMessages,
      continuingInterviewId,
      currentFramework: params.currentFramework,
      lastAgentsRef: params.lastAgentsRef,
      lastSimulationStateRef: params.lastSimulationStateRef,
      t: params.t,
      setContinuingInterviewId,
      setTransientInfoMessage: params.setTransientInfoMessage,
      showTransientError: params.showTransientError,
      setChatSaving,
    });
  };

  const handleSendChat = async () => {
    const text = chatInput.trim();
    if (!text || chatSending || !activeChatAgent) return;
    const resolved = resolveChatTargetAgent({
      activeChatAgent,
      selectedResultId: params.selectedResultId,
      savedResults: params.savedResults,
      lastAgentsRef: params.lastAgentsRef,
      lastSimulationStateRef: params.lastSimulationStateRef,
      t: params.t,
      setError: params.setError,
    });
    if (!resolved) return;

    setChatInput("");
    setChatSending(true);
    chatStreamRef.current = "";
    try {
      await streamAgentInterviewMessage({
        text,
        agent: resolved.agent,
        simulationState: resolved.simulationState,
        llmConfig: resolveDefaultModel(params.baseLlmConfig),
        existingMessages: agentChatMessages,
        chatStreamRef,
        mountedRef,
        flushTimerRef,
        t: params.t,
        addAgentChatMessage,
        setError: params.setError,
      });
    } finally {
      if (mountedRef.current) setChatSending(false);
    }
  };

  return {
    activeChatAgent,
    agentChatMessages,
    chatInput,
    setChatInput,
    chatSending,
    chatExporting,
    chatSaving,
    chatLogRef,
    handleInterviewAgent,
    handleCloseChat: () => clearAgentChat(),
    handleExportChat,
    handleSaveChat,
    handleSendChat,
  };
}
