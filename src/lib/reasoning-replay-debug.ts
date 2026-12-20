import type { ChatMessage } from "./llm-providers"
import { isTauri } from "./platform"

const TAG = "[reasoning-replay]"
const RECENT_LOG_KEY = "niko-buddy.reasoningReplayLogs"
const MAX_RECENT_LOGS = 40
const ROUTINE_REPLAY_STAGES = new Set(["agent.round.tool_assistant"])

let reasoningReplayDebugEnabled = false
let ipcContractsPromise: Promise<typeof import("./tauri-ipc-contracts.generated")> | null = null

export interface LogReasoningReplayOptions {
  /** 是否检测到真正的 reasoning_content 回放异常 */
  anomaly?: boolean
  /** 显式标记是否为常规轮次遥测（默认仅 agent.round.tool_assistant 视为常规） */
  routine?: boolean
}

export function setReasoningReplayDebugEnabled(enabled: boolean): void {
  reasoningReplayDebugEnabled = enabled
}

function isReasoningReplayDebugEnabled(): boolean {
  return reasoningReplayDebugEnabled || Boolean(
    (globalThis as Record<string, unknown>).__QMAI_REASONING_REPLAY_DEBUG__,
  )
}

export function shouldLogReasoningReplay(stage: string, anomaly = false): boolean {
  if (anomaly || isReasoningReplayDebugEnabled()) return true
  return !ROUTINE_REPLAY_STAGES.has(stage)
}

function loadIpcContracts(): Promise<typeof import("./tauri-ipc-contracts.generated")> {
  if (!ipcContractsPromise) {
    ipcContractsPromise = import("./tauri-ipc-contracts.generated").catch((err) => {
      ipcContractsPromise = null
      throw err
    })
  }
  return ipcContractsPromise
}

interface ReasoningMessageProbe {
  index: number
  role: string
  contentLen: number
  toolCallCount: number
  toolNames: string[]
  hasReasoningField: boolean
  reasoningLen: number
}

interface ReasoningReplayLogEntry {
  at: string
  stage: string
  details: Record<string, unknown>
}

const recentLogs: ReasoningReplayLogEntry[] = []

function persistRecentLogs(): void {
  try {
    if (typeof sessionStorage === "undefined") return
    sessionStorage.setItem(RECENT_LOG_KEY, JSON.stringify(recentLogs.slice(-MAX_RECENT_LOGS)))
  } catch {
    // ignore quota / private mode
  }
}

function pushRecentLog(entry: ReasoningReplayLogEntry): void {
  recentLogs.push(entry)
  if (recentLogs.length > MAX_RECENT_LOGS) {
    recentLogs.splice(0, recentLogs.length - MAX_RECENT_LOGS)
  }
  persistRecentLogs()
}

function probeReasoningMessages(messages: ChatMessage[]): ReasoningMessageProbe[] {
  return messages.map((message, index) => ({
    index,
    role: message.role,
    contentLen: typeof message.content === "string"
      ? message.content.length
      : JSON.stringify(message.content).length,
    toolCallCount: message.tool_calls?.length ?? 0,
    toolNames: (message.tool_calls ?? []).map((call) => call.function.name),
    hasReasoningField: message.reasoning_content !== undefined,
    reasoningLen: message.reasoning_content?.length ?? 0,
  }))
}

function emitToTauriTerminal(line: string): void {
  if (!isTauri()) return
  void loadIpcContracts()
    .then(({ invokeTyped }) => invokeTyped("log_diagnostic", {
      message: line,
    }))
    .catch(() => {})
}

export function logReasoningReplay(
  stage: string,
  details: Record<string, unknown>,
  options?: LogReasoningReplayOptions,
): void {
  const isAnomaly = Boolean(options?.anomaly || details.anomaly === true)
  const isRoutine = options?.routine ?? ROUTINE_REPLAY_STAGES.has(stage)
  if (isRoutine && !isAnomaly && !isReasoningReplayDebugEnabled()) {
    return
  }
  const entry: ReasoningReplayLogEntry = {
    at: new Date().toISOString(),
    stage,
    details,
  }
  pushRecentLog(entry)
  // WebView DevTools only — does NOT appear in `tauri dev` terminal.
  console.warn(TAG, stage, details)
  // Bridge to Rust eprintln so the iTerm/`tauri dev` terminal can see it.
  emitToTauriTerminal(`${TAG} ${stage} ${JSON.stringify(details)}`)
}

export function isReasoningContentRequiredError(errorDetail: string): boolean {
  return /reasoning_content/i.test(errorDetail)
    && /must be passed back/i.test(errorDetail)
}

/** Compact dump for diagnosing missing reasoning_content on tool-call assistants. */
export function summarizeReasoningReplayRisk(messages: ChatMessage[]): {
  assistantWithTools: number
  missingReasoningOnToolAssistants: number
  emptyReasoningOnToolAssistants: number
  probes: ReasoningMessageProbe[]
} {
  const probes = probeReasoningMessages(messages)
  const toolAssistants = probes.filter((probe) => probe.role === "assistant" && probe.toolCallCount > 0)
  return {
    assistantWithTools: toolAssistants.length,
    missingReasoningOnToolAssistants: toolAssistants.filter((probe) => !probe.hasReasoningField).length,
    emptyReasoningOnToolAssistants: toolAssistants.filter(
      (probe) => probe.hasReasoningField && probe.reasoningLen === 0,
    ).length,
    probes: toolAssistants,
  }
}

export function formatReasoningReplayRiskForError(
  summary: ReturnType<typeof summarizeReasoningReplayRisk>,
): string {
  const probeText = summary.probes
    .map((probe) => (
      `#${probe.index} tools=[${probe.toolNames.join(",") || "-"}] ` +
      `reasoning=${probe.hasReasoningField ? `${probe.reasoningLen}chars` : "MISSING"}`
    ))
    .join("; ")
  return (
    `[reasoning-replay] toolAssistants=${summary.assistantWithTools} ` +
    `missing=${summary.missingReasoningOnToolAssistants} ` +
    `empty=${summary.emptyReasoningOnToolAssistants}` +
    (probeText ? ` | ${probeText}` : "")
  )
}
