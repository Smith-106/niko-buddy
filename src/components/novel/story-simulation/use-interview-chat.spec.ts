// @vitest-environment jsdom
/** DISC-008 回归测试：useInterviewChat AbortController 生命周期与占位消息安全结算 */
import { act, renderHook } from "@testing-library/react";
import type { TFunction } from "i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NovelAgent, SimulationState } from "@/lib/novel/director";
import { runRegisteredProjectResetCallbacks } from "@/lib/project-reset-registry";
import { useStorySimulationStore } from "@/stores/story-simulation-store";
import type { LlmConfig } from "@/stores/wiki-store";

interface InterviewCallArgs {
  signal?: AbortSignal;
  userPrompt: string;
  onToken?: (token: string) => void;
  onDone?: () => void;
  onError?: (err: Error) => void;
}

const mocks = vi.hoisted(() => ({
  interviewAgent: vi.fn(),
  exportInterview: vi.fn(),
  saveInterview: vi.fn(),
  serializeSimulationState: vi.fn(),
  restoreInterviewAgentsFromStorage: vi.fn(),
}));

vi.mock("@/lib/novel/director", () => ({
  interviewAgent: mocks.interviewAgent,
  exportInterview: mocks.exportInterview,
  saveInterview: mocks.saveInterview,
  serializeSimulationState: mocks.serializeSimulationState,
}))
vi.mock("@/lib/novel/tools", () => ({
  resolveDefaultModel: (cfg: LlmConfig) => cfg,
}));

vi.mock("./simulation-run-helpers", () => ({
  restoreInterviewAgentsFromStorage: mocks.restoreInterviewAgentsFromStorage,
  tryRestoreSnapshotToMap: vi.fn(() => false),
}));

import { useInterviewChat } from "./use-interview-chat";

const BASE_LLM: LlmConfig = {
  provider: "openai",
  apiKey: "sk-test",
  model: "gpt-4o",
  ollamaUrl: "http://127.0.0.1:11434",
  customEndpoint: "",
  maxContextSize: 128000,
};

const TEST_AGENT = {
  characterId: "agent-1",
  name: "林渊",
  cognition: null,
  soul: "冷静克制",
  currentGoal: "查明真相",
  emotionalState: "警惕",
  knownFacts: new Set(),
  relationships: new Map(),
  powerLevel: "筑基",
  memory: {
    observedEvents: [],
    knownSecrets: new Set(),
    sentiments: new Map(),
    recentDecisions: [],
    rumorCredibility: 0.5,
  },
  knowledgeScope: [],
  personality: [],
  speakingStyle: "简短",
} as unknown as NovelAgent;

const TEST_SIM_STATE = {
  currentNodeIndex: 0,
  timeline: [],
  rumors: [],
} as unknown as SimulationState;

const tStub = ((key: string, opts?: Record<string, unknown>) =>
  opts?.message ? `${key}:${String(opts.message)}` : key) as unknown as TFunction;

function setupHook() {
  const setError = vi.fn();
  const setTransientInfoMessage = vi.fn();
  const showTransientError = vi.fn();
  const lastAgentsRef = { current: [TEST_AGENT] };
  const lastSimulationStateRef = { current: TEST_SIM_STATE };

  useStorySimulationStore.getState().setActiveChatAgent({ id: "agent-1", name: "林渊" });

  const rendered = renderHook(() =>
    useInterviewChat({
      projectPath: "/proj-a",
      baseLlmConfig: BASE_LLM,
      currentFramework: null,
      selectedResultId: null,
      savedResults: [],
      lastAgentsRef,
      lastSimulationStateRef,
      t: tStub,
      setError,
      setTransientInfoMessage,
      showTransientError,
    }),
  );

  return { ...rendered, setError, setTransientInfoMessage, showTransientError };
}

describe("DISC-008: useInterviewChat AbortController 与占位消息结算", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useStorySimulationStore.getState().reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    useStorySimulationStore.getState().reset();
  });

  it("向 interviewAgent 透传 AbortSignal 并在正常 onDone 时写入完整回复", async () => {
    let receivedSignal: AbortSignal | undefined;
    mocks.interviewAgent.mockImplementation(async (opts: InterviewCallArgs) => {
      receivedSignal = opts.signal;
      opts.onToken?.("你好，");
      opts.onToken?.("道友。");
      opts.onDone?.();
    });

    const { result } = setupHook();
    act(() => {
      result.current.setChatInput("你是谁？");
    });
    await act(async () => {
      await result.current.handleSendChat();
    });

    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    expect(receivedSignal?.aborted).toBe(false);
    const msgs = useStorySimulationStore.getState().agentChatMessages;
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe("user");
    expect(msgs[1].role).toBe("agent");
    expect(msgs[1].content).toBe("你好，道友。");
    expect(result.current.chatSending).toBe(false);
  });

  it("有部分输出时卸载：立即 abort signal、将缓冲文本落入占位消息，且忽略卸载后迟到回调", async () => {
    let capturedOpts: InterviewCallArgs | undefined;
    let resolvePending!: () => void;
    mocks.interviewAgent.mockImplementation(async (opts: InterviewCallArgs) => {
      capturedOpts = opts;
      opts.onToken?.("半句回答");
      await new Promise<void>((resolve) => {
        resolvePending = resolve;
      });
    });

    const { result, unmount, setError } = setupHook();
    act(() => {
      result.current.setChatInput("追问");
    });

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.handleSendChat();
    });
    expect(capturedOpts?.signal?.aborted).toBe(false);

    // 64ms 定时批刷触发前直接卸载
    unmount();

    expect(capturedOpts?.signal?.aborted).toBe(true);
    const msgsAfterUnmount = useStorySimulationStore.getState().agentChatMessages;
    expect(msgsAfterUnmount).toHaveLength(2);
    expect(msgsAfterUnmount[1].content).toBe("半句回答");

    // 卸载后迟到 token / error 不得再改写消息或触发错误上报
    capturedOpts?.onToken?.("卸载后泄漏");
    capturedOpts?.onError?.(new Error("aborted"));
    resolvePending();
    await sendPromise;

    expect(useStorySimulationStore.getState().agentChatMessages[1].content).toBe("半句回答");
    expect(setError).not.toHaveBeenCalled();
  });

  it("0-token 流进行中卸载：abort signal 并移除空占位消息（保留用户消息）", async () => {
    let capturedOpts: InterviewCallArgs | undefined;
    let resolvePending!: () => void;
    mocks.interviewAgent.mockImplementation(async (opts: InterviewCallArgs) => {
      capturedOpts = opts;
      await new Promise<void>((resolve) => {
        resolvePending = resolve;
      });
    });

    const { result, unmount } = setupHook();
    act(() => {
      result.current.setChatInput("无响应问题");
    });

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.handleSendChat();
    });
    expect(useStorySimulationStore.getState().agentChatMessages).toHaveLength(2);

    unmount();

    expect(capturedOpts?.signal?.aborted).toBe(true);
    const msgs = useStorySimulationStore.getState().agentChatMessages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].role).toBe("user");
    expect(msgs[0].content).toBe("无响应问题");

    resolvePending();
    await sendPromise;
  });

  it("跨项目重置后再卸载：只 abort signal，不向已重置的 store 写穿旧项目部分文本", async () => {
    let capturedOpts: InterviewCallArgs | undefined;
    let resolvePending!: () => void;
    mocks.interviewAgent.mockImplementation(async (opts: InterviewCallArgs) => {
      capturedOpts = opts;
      opts.onToken?.("旧项目机密文本");
      await new Promise<void>((resolve) => {
        resolvePending = resolve;
      });
    });

    const { result, unmount } = setupHook();
    act(() => {
      result.current.setChatInput("旧项目提问");
    });

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.handleSendChat();
    });

    // 模拟切换项目：触发统一 reset 并写入新项目消息
    runRegisteredProjectResetCallbacks();
    useStorySimulationStore.getState().addAgentChatMessage({
      id: "new-proj-msg",
      role: "user",
      content: "新项目消息",
      timestamp: new Date().toISOString(),
    });

    // 旧视图卸载时 placeholderId 已不存在于 store，不得污染新项目消息列表
    unmount();

    expect(capturedOpts?.signal?.aborted).toBe(true);
    const msgs = useStorySimulationStore.getState().agentChatMessages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0].id).toBe("new-proj-msg");
    expect(msgs[0].content).toBe("新项目消息");

    resolvePending();
    await sendPromise;
  });

  it("0-token 错误（onError + throw 与直接 reject）：移除空占位消息并上报错误", async () => {
    mocks.interviewAgent.mockImplementationOnce(async (opts: InterviewCallArgs) => {
      const err = new Error("network down");
      opts.onError?.(err);
      throw err;
    });

    const { result, setError } = setupHook();
    act(() => {
      result.current.setChatInput("第一次失败");
    });
    await act(async () => {
      await result.current.handleSendChat();
    });

    expect(useStorySimulationStore.getState().agentChatMessages).toHaveLength(1);
    expect(useStorySimulationStore.getState().agentChatMessages[0].role).toBe("user");
    expect(setError).toHaveBeenCalled();

    // 直接 reject（未调用 onError）同样清理空占位消息
    setError.mockClear();
    mocks.interviewAgent.mockRejectedValueOnce(new Error("direct boom"));
    act(() => {
      result.current.setChatInput("第二次失败");
    });
    await act(async () => {
      await result.current.handleSendChat();
    });

    const msgs = useStorySimulationStore.getState().agentChatMessages;
    expect(msgs).toHaveLength(2);
    expect(msgs.every((m) => m.role === "user")).toBe(true);
    expect(setError).toHaveBeenCalled();
  });

  it("DISC-008-R1: 已收 token 后 onError + throw 不得二次结算删除半截回复或重复上报错误", async () => {
    mocks.interviewAgent.mockImplementationOnce(async (opts: InterviewCallArgs) => {
      opts.onToken?.("半截有效回答");
      const err = new Error("mid-stream disconnect");
      opts.onError?.(err);
      throw err;
    });

    const { result, setError } = setupHook();
    act(() => {
      result.current.setChatInput("追问真相");
    });
    await act(async () => {
      await result.current.handleSendChat();
    });

    const msgs = useStorySimulationStore.getState().agentChatMessages;
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe("user");
    expect(msgs[1].role).toBe("agent");
    expect(msgs[1].content).toBe("半截有效回答");
    expect(setError).toHaveBeenCalledTimes(1);
    expect(setError).toHaveBeenCalledWith("mid-stream disconnect");
  });

  it("新发送（同帧重入）与关闭/切换采访均中止前序 AbortController 且不误报中止错误", async () => {
    const signals: AbortSignal[] = [];
    const resolvers: Array<() => void> = [];
    mocks.interviewAgent.mockImplementation(async (opts: InterviewCallArgs) => {
      if (opts.signal) signals.push(opts.signal);
      opts.onToken?.(`reply:${opts.userPrompt}`);
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
    });

    const { result, setError } = setupHook();
    act(() => {
      result.current.setChatInput("问题一");
    });

    // 同一渲染周期连续触发两次 handleSendChat（模拟 chatSending 尚未重渲染时的重入）
    let firstPromise!: Promise<void>;
    let secondPromise!: Promise<void>;
    act(() => {
      firstPromise = result.current.handleSendChat();
      secondPromise = result.current.handleSendChat();
    });

    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);

    // 关闭采访面板应中止第二个在途流并恢复 chatSending=false
    act(() => {
      result.current.handleCloseChat();
    });
    expect(signals[1].aborted).toBe(true);
    expect(result.current.chatSending).toBe(false);

    resolvers.forEach((r) => r());
    await Promise.all([firstPromise, secondPromise]);
    expect(setError).not.toHaveBeenCalled();
  });
});
